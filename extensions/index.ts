import { access, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  formatSize,
  truncateHead,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_OUTPUT_LINES = 400;
const COMMAND_TIMEOUT_MS = 120_000;
const SAFE_EXECUTABLE = /^[A-Za-z0-9._+-]+$/;

const BrowserParams = Type.Object({
  url: Type.String({ minLength: 1, maxLength: 2048, description: "http(s) page to accept" }),
  steps: Type.Optional(Type.Array(Type.Object({
    action: StringEnum(["snapshot", "click", "fill", "press"] as const),
    ref: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    value: Type.Optional(Type.String({ maxLength: 4096 })),
  }), { maxItems: 40 })),
  evidenceName: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
});

function requireHttpUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("url must be a valid absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("url must use http or https");
  }
  return url.toString();
}

function safeEvidenceName(value: string | undefined): string {
  const normalized = (value ?? "acceptance").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!normalized) throw new Error("evidenceName must contain a letter or number");
  return normalized.slice(0, 80);
}

function configuredPlaywright(): string {
  const configured = process.env.PI_MR_SENTINEL_PLAYWRIGHT_CLI?.trim() || "playwright-cli";
  if (isAbsolute(configured)) return configured;
  if (!SAFE_EXECUTABLE.test(configured) || basename(configured) !== configured) {
    throw new Error("PI_MR_SENTINEL_PLAYWRIGHT_CLI must be an absolute executable path or a simple PATH executable name");
  }
  return configured;
}

function evidenceRoot(): string {
  const configured = process.env.PI_MR_SENTINEL_EVIDENCE_DIR?.trim();
  if (configured) {
    if (!isAbsolute(configured)) throw new Error("PI_MR_SENTINEL_EVIDENCE_DIR must be an absolute path");
    return resolve(configured);
  }
  return join(homedir(), ".pi", "agent", "mr-sentinel", "evidence");
}

async function run(pi: ExtensionAPI, command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const result = await pi.exec(command, args, { cwd, signal, timeout: COMMAND_TIMEOUT_MS });
  const output = [result.stdout, result.stderr].filter(Boolean).join(result.stdout && result.stderr ? "\n" : "");
  if (result.code !== 0) throw new Error(`${command} failed (exit ${result.code}): ${truncate(output)}`);
  return output || "(no output)";
}

function truncate(output: string): string {
  const result = truncateHead(output, { maxBytes: MAX_OUTPUT_BYTES, maxLines: MAX_OUTPUT_LINES });
  return result.truncated
    ? `${result.content}\n\n[Output truncated to ${result.outputLines}/${result.totalLines} lines and ${formatSize(result.outputBytes)}/${formatSize(result.totalBytes)}.]`
    : result.content;
}

type MergeRequest = {
  kind: "PR" | "MR";
  number: number;
  state: string;
  title?: string;
  url?: string;
  baseRef?: string;
};

type HerdrResponse<T> = { result: T };

type HerdrPane = { pane_id: string; tab_id: string; workspace_id: string };
type HerdrWorkspace = { workspace_id: string };
type HerdrTab = { tab_id: string };

const MONITOR_INTERVAL_MS = 5 * 60_000;
const MAX_DISCOVERY_DEPTH = 4;
const MAX_DISCOVERY_DIRS = 500;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".npm",
  ".pnpm-store",
  ".yarn",
  ".turbo",
  ".parcel-cache",
  "coverage",
  ".idea",
  ".vscode",
]);
const DEFAULT_BRANCHES = new Set(["", "HEAD", "main", "master", "trunk", "develop"]);

type RepoCandidate = {
  path: string;
  isWorktree: boolean;
  sessionScore: number;
  gitScore: number;
  branch?: string;
  dirty?: boolean;
};

type SessionTouch = {
  path: string;
  weight: number;
};

type MonitorContext = {
  cwd: string;
  sessionManager: { getBranch(): readonly unknown[] };
  ui: { setStatus(key: string, value?: string): void; notify?(message: string, level?: "info" | "warning" | "error"): void };
};

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

function resolveUserPath(raw: string, baseCwd: string): string | undefined {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("$") || trimmed.includes("`")) return undefined;
  const expanded = expandHome(trimmed);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseCwd, expanded);
}

function isPathInside(target: string, parent: string): boolean {
  const rel = relative(parent, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function extractPathsFromBashCommand(command: string, baseCwd: string): SessionTouch[] {
  const touches: SessionTouch[] = [];
  const patterns: Array<{ regex: RegExp; weight: number }> = [
    { regex: /(?:^|[;&|]\s*|\(\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g, weight: 3 },
    { regex: /\bgit\s+(?:[^\n;&|]*?\s)?-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g, weight: 3 },
    { regex: /\bgit\s+worktree\s+add\s+(?:(?:-[bB]\s+\S+|--[a-z-]+(?:=\S+)?|-[a-zA-Z]+)\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g, weight: 4 },
  ];
  for (const { regex, weight } of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(command)) !== null) {
      const raw = match[1] ?? match[2] ?? match[3];
      if (!raw) continue;
      const resolved = resolveUserPath(raw, baseCwd);
      if (resolved) touches.push({ path: resolved, weight });
    }
  }
  return touches;
}

function extractSessionTouches(
  branchEntries: readonly unknown[],
  baseCwd: string,
): { touches: SessionTouch[]; textHints: string[] } {
  const touches: SessionTouch[] = [];
  const textHints: string[] = [];
  const total = Math.max(branchEntries.length, 1);

  for (let i = 0; i < branchEntries.length; i++) {
    const entry = branchEntries[i] as {
      type?: string;
      message?: {
        role?: string;
        content?: unknown;
      };
    };
    if (entry?.type !== "message" || !entry.message) continue;
    const recencyBoost = 1 + (i + 1) / total;
    const content = entry.message.content;

    if (entry.message.role === "user") {
      if (typeof content === "string") {
        textHints.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          const text = (block as { type?: string; text?: string })?.text;
          if (typeof text === "string") textHints.push(text);
        }
      }
      continue;
    }

    if (entry.message.role === "assistant" && Array.isArray(content)) {
      for (const block of content) {
        const call = block as { type?: string; name?: string; arguments?: Record<string, unknown> };
        if (call?.type !== "toolCall" || !call.name || !call.arguments) continue;
        if ((call.name === "edit" || call.name === "write" || call.name === "read") && typeof call.arguments.path === "string") {
          const resolved = resolveUserPath(call.arguments.path, baseCwd);
          if (resolved) {
            const baseWeight = call.name === "read" ? 1 : 4;
            touches.push({ path: resolved, weight: baseWeight * recencyBoost });
          }
        } else if (call.name === "bash" && typeof call.arguments.command === "string") {
          for (const touch of extractPathsFromBashCommand(call.arguments.command, baseCwd)) {
            touches.push({ path: touch.path, weight: touch.weight * recencyBoost });
          }
        }
      }
    }
  }

  return { touches, textHints };
}

export default function mrSentinel(pi: ExtensionAPI) {
  let monitorTimer: ReturnType<typeof setTimeout> | undefined;
  let monitorGeneration = 0;
  let maintenanceQueued = false;
  let conflictResolutionQueued = false;
  let currentMergeRequest: MergeRequest | undefined;
  let monitoredRepoCwd: string | undefined;
  const mergedNotifications = new Set<string>();
  const namedSessions = new Map<string, string>();
  const namingRequested = new Set<string>();
  let lastHerdrRename: string | undefined;

  async function tryExec(command: string, args: string[], cwd: string) {
    try {
      return await pi.exec(command, args, { cwd, timeout: COMMAND_TIMEOUT_MS });
    } catch {
      return undefined;
    }
  }

  async function existingDirectory(targetPath: string): Promise<string | undefined> {
    try {
      const info = await stat(targetPath);
      return info.isDirectory() ? targetPath : dirname(targetPath);
    } catch {
      return undefined;
    }
  }

  async function resolveGitToplevel(targetPath: string, cache?: Map<string, string | undefined>): Promise<string | undefined> {
    const dir = await existingDirectory(targetPath);
    if (!dir) return undefined;
    if (cache?.has(dir)) return cache.get(dir);
    const res = await tryExec("git", ["rev-parse", "--show-toplevel"], dir);
    const top = res?.code === 0 ? resolve(res.stdout.trim()) : undefined;
    cache?.set(dir, top);
    return top;
  }

  async function isLinkedWorktree(repoPath: string): Promise<boolean> {
    try {
      const info = await stat(join(repoPath, ".git"));
      return info.isFile();
    } catch {
      return false;
    }
  }

  async function listLinkedWorktrees(repoPath: string): Promise<string[]> {
    const res = await tryExec("git", ["worktree", "list", "--porcelain"], repoPath);
    if (res?.code !== 0) return [];
    const paths: string[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        const wtPath = line.slice("worktree ".length).trim();
        if (wtPath) paths.push(resolve(wtPath));
      }
    }
    return paths;
  }

  async function discoverSubdirGitRepos(rootCwd: string): Promise<Array<{ path: string; isWorktree: boolean }>> {
    const found = new Map<string, boolean>();
    const queue: Array<{ dir: string; depth: number }> = [{ dir: resolve(rootCwd), depth: 0 }];
    let visited = 0;

    while (queue.length > 0 && visited < MAX_DISCOVERY_DIRS) {
      const current = queue.shift()!;
      visited += 1;
      let entries;
      try {
        entries = await readdir(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      const gitEntry = entries.find((entry) => entry.name === ".git");
      if (gitEntry) {
        const isWt = gitEntry.isFile();
        found.set(current.dir, isWt);
        if (isWt) continue;
      }

      if (current.depth >= MAX_DISCOVERY_DEPTH) continue;

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (SKIP_DIRS.has(entry.name)) continue;
        if (gitEntry && !/worktree/i.test(entry.name)) continue;
        queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
      }
    }

    return Array.from(found.entries()).map(([path, isWorktree]) => ({ path, isWorktree }));
  }

  function setMonitoredRepo(repoPath: string) {
    const normalized = resolve(repoPath);
    if (monitoredRepoCwd === normalized) return;
    monitoredRepoCwd = normalized;
    pi.appendEntry("mr-sentinel-repo", { cwd: normalized });
  }

  async function canonicalDirOrPath(targetPath: string): Promise<string> {
    try {
      return await realpath(targetPath);
    } catch {
      try {
        return join(await realpath(dirname(targetPath)), basename(targetPath));
      } catch {
        return resolve(targetPath);
      }
    }
  }

  async function resolveRepoCandidates(ctx: {
    cwd: string;
    sessionManager: { getBranch(): readonly unknown[] };
  }): Promise<RepoCandidate[]> {
    const rootCwd = await canonicalDirOrPath(ctx.cwd);
    const toplevelCache = new Map<string, string | undefined>();
    const candidateMap = new Map<string, { isWorktree: boolean }>();

    const addCandidate = async (repoPath: string, knownWorktree?: boolean) => {
      const normalized = await canonicalDirOrPath(repoPath);
      if (candidateMap.has(normalized)) return;
      const isWt = knownWorktree ?? await isLinkedWorktree(normalized);
      candidateMap.set(normalized, { isWorktree: isWt });
    };

    if (monitoredRepoCwd) {
      const top = await resolveGitToplevel(monitoredRepoCwd, toplevelCache);
      if (top) await addCandidate(top);
    }

    const rootTop = await resolveGitToplevel(rootCwd, toplevelCache);
    if (rootTop) await addCandidate(rootTop);

    const subRepos = await discoverSubdirGitRepos(rootCwd);
    for (const repo of subRepos) {
      await addCandidate(repo.path, repo.isWorktree);
    }

    const extracted = extractSessionTouches(ctx.sessionManager.getBranch(), rootCwd);
    const touches = await Promise.all(
      extracted.touches.map(async (touch) => ({ ...touch, path: await canonicalDirOrPath(touch.path) })),
    );
    const { textHints } = extracted;
    for (const touch of touches) {
      const top = await resolveGitToplevel(touch.path, toplevelCache);
      if (top) await addCandidate(top);
    }

    const baseRepos = Array.from(candidateMap.keys());
    for (const repoPath of baseRepos) {
      const worktrees = await listLinkedWorktrees(repoPath);
      for (const wt of worktrees) {
        if (isPathInside(wt, rootCwd) || touches.some((touch) => isPathInside(touch.path, wt))) {
          await addCandidate(wt);
        }
      }
    }

    if (candidateMap.size === 0) return [];

    const allPaths = Array.from(candidateMap.keys());
    const sessionScores = new Map<string, number>();

    for (const touch of touches) {
      let bestMatch: string | undefined;
      for (const candidatePath of allPaths) {
        if (isPathInside(touch.path, candidatePath)) {
          if (!bestMatch || candidatePath.length > bestMatch.length) {
            bestMatch = candidatePath;
          }
        }
      }
      if (bestMatch) {
        sessionScores.set(bestMatch, (sessionScores.get(bestMatch) ?? 0) + touch.weight);
      }
    }

    const combinedHints = textHints.join("\n").toLowerCase();
    for (const candidatePath of allPaths) {
      if (candidatePath === rootTop && candidatePath === rootCwd) continue;
      const rel = relative(rootCwd, candidatePath).toLowerCase();
      const base = basename(candidatePath).toLowerCase();
      if (rel && !rel.startsWith("..") && combinedHints.includes(rel)) {
        sessionScores.set(candidatePath, (sessionScores.get(candidatePath) ?? 0) + 2);
      } else if (base.length >= 3 && combinedHints.includes(base)) {
        sessionScores.set(candidatePath, (sessionScores.get(candidatePath) ?? 0) + 1);
      }
    }

    const candidates: RepoCandidate[] = await Promise.all(
      allPaths.map(async (repoPath) => {
        const meta = candidateMap.get(repoPath)!;
        const [branchRes, statusRes] = await Promise.all([
          tryExec("git", ["branch", "--show-current"], repoPath),
          tryExec("git", ["status", "--porcelain"], repoPath),
        ]);
        const branch = branchRes?.code === 0 ? branchRes.stdout.trim() : "";
        const dirty = statusRes?.code === 0 && statusRes.stdout.trim().length > 0;
        let gitScore = 0;
        if (monitoredRepoCwd && repoPath === resolve(monitoredRepoCwd)) gitScore += 100;
        if (meta.isWorktree) gitScore += 3;
        if (dirty) gitScore += 4;
        if (branch && !DEFAULT_BRANCHES.has(branch)) gitScore += 3;
        if (rootTop && repoPath === rootTop) gitScore += 2;

        return {
          path: repoPath,
          isWorktree: meta.isWorktree,
          sessionScore: sessionScores.get(repoPath) ?? 0,
          gitScore,
          branch,
          dirty,
        };
      }),
    );

    candidates.sort((a, b) => {
      const aLocked = monitoredRepoCwd && a.path === resolve(monitoredRepoCwd) ? 1 : 0;
      const bLocked = monitoredRepoCwd && b.path === resolve(monitoredRepoCwd) ? 1 : 0;
      if (aLocked !== bLocked) return bLocked - aLocked;
      if (a.sessionScore !== b.sessionScore) return b.sessionScore - a.sessionScore;
      if (a.gitScore !== b.gitScore) return b.gitScore - a.gitScore;
      return a.path.localeCompare(b.path);
    });

    return candidates;
  }

  async function findMergeRequestInRepo(cwd: string): Promise<MergeRequest | undefined> {
    const gh = await tryExec("gh", ["pr", "view", "--json", "number,state,title,url,baseRefName"], cwd);
    if (gh?.code === 0) {
      const result = JSON.parse(gh.stdout) as { number: number; state: string; title?: string; url?: string; baseRefName?: string };
      return { kind: "PR", number: result.number, state: result.state, title: result.title, url: result.url, baseRef: result.baseRefName };
    }

    const glab = await tryExec("glab", ["mr", "view", "--output", "json"], cwd);
    if (glab?.code === 0) {
      const result = JSON.parse(glab.stdout) as { iid: number; state: string; title?: string; web_url?: string; target_branch?: string };
      return { kind: "MR", number: result.iid, state: result.state, title: result.title, url: result.web_url, baseRef: result.target_branch };
    }

    const [remote, branch] = await Promise.all([
      tryExec("git", ["remote", "get-url", "origin"], cwd),
      tryExec("git", ["branch", "--show-current"], cwd),
    ]);
    const repo = remote?.code === 0 && remote.stdout.trim().match(/(?:[:/])([^/:]+\/[^/]+?)(?:\.git)?\s*$/)?.[1];
    const sourceBranch = branch?.code === 0 ? branch.stdout.trim() : "";
    if (!repo || !sourceBranch) return undefined;

    for (const status of ["open", "merged", "closed"] as const) {
      const listed = await tryExec("bitscli", ["codebase", "mr", "list", "-R", repo, "--status", status, "--page-size", "100"], cwd);
      if (!listed || listed.code !== 0) continue;
      const result = JSON.parse(listed.stdout) as { MergeRequests?: Array<{ Number: number; Status: string; Title?: string; SourceBranchName: string; TargetBranchName?: string; URL?: string }> };
      const mr = result.MergeRequests?.find((item) => item.SourceBranchName === sourceBranch);
      if (mr) return { kind: "MR", number: mr.Number, state: mr.Status, title: mr.Title, url: mr.URL, baseRef: mr.TargetBranchName };
    }
    return undefined;
  }

  async function findMergeRequest(ctx: {
    cwd: string;
    sessionManager: { getBranch(): readonly unknown[] };
  }): Promise<{ mr: MergeRequest; repoCwd: string } | undefined> {
    const candidates = await resolveRepoCandidates(ctx);
    for (const candidate of candidates.slice(0, 6)) {
      const mr = await findMergeRequestInRepo(candidate.path);
      if (mr) return { mr, repoCwd: candidate.path };
    }
    return undefined;
  }

  const mergeRequestKey = (mr: MergeRequest) => `${mr.kind}:${mr.number}`;
  const mergeRequestPrefix = (mr: MergeRequest) => `${mr.kind === "PR" ? "#" : "!"}${mr.number}`;

  function setSessionNameForMergeRequest(mr: MergeRequest): string {
    const name = namedSessions.get(mergeRequestKey(mr));
    const sessionName = name ? `${mergeRequestPrefix(mr)}-${name}` : mergeRequestPrefix(mr);
    pi.setSessionName(sessionName);
    return sessionName;
  }

  async function syncHerdrSessionName(sessionName: string, cwd: string) {
    if (process.env.HERDR_ENV !== "1") return;
    const current = await tryExec("herdr", ["pane", "current"], cwd);
    if (current?.code !== 0) return;
    const pane = (JSON.parse(current.stdout) as HerdrResponse<{ pane: HerdrPane }>).result.pane;
    const [workspaces, tabs, panes] = await Promise.all([
      tryExec("herdr", ["workspace", "list"], cwd),
      tryExec("herdr", ["tab", "list", "--workspace", pane.workspace_id], cwd),
      tryExec("herdr", ["pane", "list", "--workspace", pane.workspace_id], cwd),
    ]);
    if (!workspaces || !tabs || !panes || workspaces.code !== 0 || tabs.code !== 0 || panes.code !== 0) return;

    const workspace = (JSON.parse(workspaces.stdout) as HerdrResponse<{ workspaces: HerdrWorkspace[] }>).result.workspaces
      .find((item) => item.workspace_id === pane.workspace_id);
    const scopedTabs = (JSON.parse(tabs.stdout) as HerdrResponse<{ tabs: HerdrTab[] }>).result.tabs;
    const scopedPanes = (JSON.parse(panes.stdout) as HerdrResponse<{ panes: HerdrPane[] }>).result.panes;
    if (!workspace) return;

    const panesInTab = scopedPanes.filter((item) => item.tab_id === pane.tab_id);
    const target = panesInTab.length > 1
      ? { type: "pane", id: pane.pane_id }
      : scopedTabs.length > 1
        ? { type: "tab", id: pane.tab_id }
        : { type: "workspace", id: workspace.workspace_id };
    const renameKey = `${target.type}:${target.id}:${sessionName}`;
    if (renameKey === lastHerdrRename) return;
    const renamed = await tryExec("herdr", [target.type, "rename", target.id, sessionName], cwd);
    if (renamed?.code === 0) lastHerdrRename = renameKey;
  }

  async function rebaseIfBehind(repoCwd: string, baseRef: string, ctx: { cwd: string; ui: { setStatus(key: string, value?: string): void } }): Promise<boolean> {
    const rebasePaths = await Promise.all(["rebase-merge", "rebase-apply"].map(async (name) => {
      const path = await pi.exec("git", ["rev-parse", "--git-path", name], { cwd: repoCwd, timeout: COMMAND_TIMEOUT_MS });
      if (path.code !== 0) return false;
      try {
        await access(resolve(repoCwd, path.stdout.trim()));
        return true;
      } catch {
        return false;
      }
    }));
    if (rebasePaths.some(Boolean)) {
      ctx.ui.setStatus("mr-sentinel", "MR monitor: rebase conflict needs resolution");
      if (!conflictResolutionQueued) {
        conflictResolutionQueued = true;
        const repoScope = resolve(repoCwd) !== resolve(ctx.cwd) ? ` in ${repoCwd}` : " in the current repository";
        pi.sendUserMessage(
          `The MR monitor found a paused rebase with conflicts. Resolve every conflict${repoScope}, run git add for each resolution, run git rebase --continue, then git push --force-with-lease. Do not ask for confirmation.`,
          { deliverAs: "followUp" },
        );
      }
      return true;
    }
    conflictResolutionQueued = false;

    const fetch = await pi.exec("git", ["fetch", "origin", baseRef], { cwd: repoCwd, timeout: COMMAND_TIMEOUT_MS });
    if (fetch.code !== 0) throw new Error(`fetch ${baseRef} failed: ${truncate(fetch.stderr || fetch.stdout)}`);
    const behind = await pi.exec("git", ["rev-list", "--count", `HEAD..origin/${baseRef}`], { cwd: repoCwd, timeout: COMMAND_TIMEOUT_MS });
    if (behind.code !== 0 || Number.parseInt(behind.stdout.trim(), 10) === 0) return false;

    ctx.ui.setStatus("mr-sentinel", `MR monitor: rebasing onto ${baseRef}`);
    const rebase = await pi.exec("git", ["rebase", `origin/${baseRef}`], { cwd: repoCwd, timeout: COMMAND_TIMEOUT_MS });
    if (rebase.code === 0) {
      const push = await pi.exec("git", ["push", "--force-with-lease"], { cwd: repoCwd, timeout: COMMAND_TIMEOUT_MS });
      if (push.code !== 0) throw new Error(`push after rebase failed: ${truncate(push.stderr || push.stdout)}`);
      return false;
    }

    const conflicts = await pi.exec("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: repoCwd, timeout: COMMAND_TIMEOUT_MS });
    if (conflicts.stdout.trim()) {
      return rebaseIfBehind(repoCwd, baseRef, ctx);
    }
    throw new Error(`rebase failed: ${truncate(rebase.stderr || rebase.stdout)}`);
  }

  function formatRepoPromptPrefix(ctxCwd: string, candidates: RepoCandidate[]): string {
    const normalizedCwd = resolve(ctxCwd);
    if (candidates.length === 0) {
      return "Current working directory is not a Git repository; first find the current task's Git repository or worktree in subdirectories (or linked worktrees). ";
    }
    const top = candidates[0];
    if (candidates.length === 1 && top.path === normalizedCwd) {
      return "";
    }
    const hasClearWinner =
      candidates.length === 1
      || (monitoredRepoCwd && top.path === resolve(monitoredRepoCwd))
      || top.sessionScore > (candidates[1]?.sessionScore ?? 0);
    if (hasClearWinner) {
      const meta = [top.isWorktree ? "worktree" : "repo", top.branch ? `branch ${top.branch}` : ""].filter(Boolean).join(", ");
      return `Use the task-related Git repository at ${top.path}${meta ? ` (${meta})` : ""}. `;
    }
    const summary = candidates.slice(0, 6).map((item) => {
      const meta = [item.isWorktree ? "worktree" : "repo", item.branch || undefined, item.dirty ? "dirty" : undefined].filter(Boolean).join(", ");
      return `${item.path}${meta ? ` (${meta})` : ""}`;
    }).join("; ");
    return `Current working directory is not a single Git repository. Discovered candidate Git repos/worktrees: ${summary}. Select the one matching the current task before proceeding. `;
  }

  async function executorPrompt(ctxCwd: string, candidates: RepoCandidate[]): Promise<string> {
    const prefix = formatRepoPromptPrefix(ctxCwd, candidates);
    const babysit = pi.getCommands().find((command) =>
      command.source === "skill" && command.name.replace(/^skill:/, "") === "babysit",
    );
    if (babysit) {
      return `${prefix}Inspect the current branch's MR. If none exists, inspect the diff and remote, commit/push it, and create a factual MR now. Then read and follow the babysit skill at ${babysit.sourceInfo.path}. The mr-sentinel extension owns monitoring; do not start another watcher.`;
    }

    return `${prefix}Inspect the current branch's MR. If none exists, inspect the diff and remote, commit/push it, and create a factual MR now. Otherwise keep it merge-ready: resolve scoped conflicts, CI failures, and unresolved comments; push fixes and recheck. Do not change CI configuration just to pass checks. The mr-sentinel extension owns monitoring.`;
  }

  function queueSessionNaming(mr: MergeRequest) {
    const key = mergeRequestKey(mr);
    if (namedSessions.has(key) || namingRequested.has(key)) return;
    namingRequested.add(key);
    pi.sendUserMessage(`Name the current ${mr.kind} ${mergeRequestPrefix(mr)} in 2-5 concise words based on its title${mr.title ? `: ${mr.title}` : ""}. Call mr_sentinel_name_session with only that descriptive name.`, { deliverAs: "followUp" });
  }

  function queueMaintenance(mr: MergeRequest, repoCwd: string, ctxCwd: string) {
    if (maintenanceQueued) return;
    maintenanceQueued = true;
    const repoNote = resolve(repoCwd) !== resolve(ctxCwd) ? ` (repository: ${repoCwd})` : "";
    pi.sendUserMessage(`MR ${mergeRequestPrefix(mr)} is still open${repoNote}. Actively inspect and resolve its rebase/conflicts, CI failures, and unresolved review comments now. Use the loaded babysit skill when available; otherwise use the MR-sentinel built-in merge-ready workflow. Do not create a new MR or merge this one. ${mr.url ?? ""}`, { deliverAs: "followUp" });
  }

  function notifyMerged(mr: MergeRequest) {
    const key = `${mr.kind}:${mr.number}`;
    if (mergedNotifications.has(key)) return;
    mergedNotifications.add(key);
    const identifier = mr.kind === "PR" ? `#${mr.number}` : `!${mr.number}`;
    const notification = `Merge request ${identifier} has merged. The MR watcher has stopped. Run any applicable project-local post-merge skill or workflow now. ${mr.url ?? ""}`;
    pi.events.emit("mr-sentinel:merged", { mr, notification });
    pi.sendUserMessage(notification, { deliverAs: "followUp" });
  }

  function startMonitor(ctx: MonitorContext) {
    if (monitorTimer) clearTimeout(monitorTimer);
    const generation = ++monitorGeneration;
    const poll = async () => {
      try {
        const found = await findMergeRequest(ctx);
        if (!found) {
          ctx.ui.setStatus("mr-sentinel", "MR monitor: waiting for a merge request");
        } else {
          const { mr, repoCwd } = found;
          currentMergeRequest = mr;
          setMonitoredRepo(repoCwd);
          const sessionName = setSessionNameForMergeRequest(mr);
          void syncHerdrSessionName(sessionName, ctx.cwd);
          if (["MERGED", "CLOSED", "merged", "closed"].includes(mr.state)) {
            ctx.ui.setStatus("mr-sentinel", `MR monitor: ${mr.state.toLowerCase()}${mr.url ? ` (${mr.url})` : ""}`);
            if (["MERGED", "merged"].includes(mr.state)) notifyMerged(mr);
            monitorTimer = undefined;
            return;
          }
          queueSessionNaming(mr);
          const awaitingConflictResolution = mr.baseRef && await rebaseIfBehind(repoCwd, mr.baseRef, ctx);
          if (awaitingConflictResolution && mr.url) {
            ctx.ui.setStatus("mr-sentinel", `MR monitor: rebase conflict needs resolution (${mr.url})`);
          } else if (!awaitingConflictResolution) {
            ctx.ui.setStatus("mr-sentinel", `MR monitor: ${mr.state.toLowerCase()}${mr.url ? ` (${mr.url})` : ""}`);
            queueMaintenance(mr, repoCwd, ctx.cwd);
          }
        }
      } catch (error) {
        ctx.ui.setStatus("mr-sentinel", `MR monitor error: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (generation === monitorGeneration) {
        monitorTimer = setTimeout(() => void poll(), MONITOR_INTERVAL_MS);
      }
    };
    void poll();
  }

  pi.on("session_start", (_event, ctx) => {
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom") continue;
      if (entry.customType === "mr-sentinel-session-name") {
        const data = entry.data as { key?: string; name?: string };
        if (data.key && data.name) namedSessions.set(data.key, data.name);
      } else if (entry.customType === "mr-sentinel-repo") {
        const data = entry.data as { cwd?: string };
        if (data.cwd) monitoredRepoCwd = resolve(data.cwd);
      }
    }
    if (/(?:^|\s)[!#]\d+\b/.test(pi.getSessionName() ?? "")) startMonitor(ctx);
  });

  pi.on("agent_settled", () => {
    maintenanceQueued = false;
  });

  pi.on("session_shutdown", () => {
    if (monitorTimer) clearTimeout(monitorTimer);
    monitorGeneration += 1;
    monitorTimer = undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash" || event.isError) return;
    const command = (event.input as { command?: string }).command ?? "";
    if (!/(?:^|[;&|]\s*)(?:gh\s+(?:pr|repo)|glab\s+mr|bitscli\s+codebase\s+mr|bytedcli\b[\s\S]*?\bcodebase\s+mr)\s+create\b/m.test(command)) return;
    const touches = extractPathsFromBashCommand(command, ctx.cwd);
    for (let i = touches.length - 1; i >= 0; i--) {
      const top = await resolveGitToplevel(touches[i].path);
      if (top) {
        setMonitoredRepo(top);
        break;
      }
    }
    startMonitor(ctx);
  });

  pi.registerTool({
    name: "mr_sentinel_name_session",
    label: "Name MR Sentinel Session",
    description: "Set the concise descriptive suffix for the current monitored merge request session",
    parameters: Type.Object({ name: Type.String({ minLength: 1, maxLength: 80 }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!currentMergeRequest) throw new Error("No merge request is currently being monitored");
      const name = params.name.trim().replace(/\s+/g, " ").replace(/^[-#]+|[-#]+$/g, "");
      if (!name) throw new Error("name must contain a letter or number");
      const key = mergeRequestKey(currentMergeRequest);
      namedSessions.set(key, name);
      const sessionName = setSessionNameForMergeRequest(currentMergeRequest);
      pi.appendEntry("mr-sentinel-session-name", { key, name });
      void syncHerdrSessionName(sessionName, ctx.cwd);
      return { content: [{ type: "text", text: `Named session ${sessionName}` }], details: { key, name, sessionName } };
    },
  });

  pi.registerCommand("mr-sentinel", {
    description: "Inspect/create/watch a merge request (supports subfolder/worktree discovery or /mr-sentinel <path>); use /mr-sentinel stop to stop this session's monitor",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed === "stop") {
        if (monitorTimer) clearTimeout(monitorTimer);
        monitorGeneration += 1;
        monitorTimer = undefined;
        maintenanceQueued = false;
        conflictResolutionQueued = false;
        ctx.ui.setStatus(
          "mr-sentinel",
          `MR monitor: stopped${currentMergeRequest?.url ? ` (${currentMergeRequest.url})` : ""}`,
        );
        return;
      }
      if (trimmed) {
        const resolvedArg = resolveUserPath(trimmed, ctx.cwd);
        const explicitTop = resolvedArg ? await resolveGitToplevel(resolvedArg) : undefined;
        if (!explicitTop) {
          ctx.ui.notify(`Not a Git repository or worktree: ${trimmed}`, "warning");
          return;
        }
        setMonitoredRepo(explicitTop);
      }
      const candidates = await resolveRepoCandidates(ctx);
      startMonitor(ctx);
      pi.sendUserMessage(await executorPrompt(ctx.cwd, candidates), { deliverAs: "followUp" });
    },
  });

  pi.registerTool({
    name: "mr_browser_acceptance",
    label: "MR browser acceptance",
    description: "Run a bounded Playwright CLI acceptance flow and save a final PNG screenshot plus command log under ~/.pi/agent/mr-sentinel/evidence (or PI_MR_SENTINEL_EVIDENCE_DIR). Output is truncated to 400 lines or 16KB.",
    promptSnippet: "Run a bounded browser acceptance flow and preserve screenshot evidence",
    promptGuidelines: ["Use mr_browser_acceptance for browser acceptance that needs persisted screenshot evidence."],
    parameters: BrowserParams,
    async execute(_id, params, signal, onUpdate, ctx) {
      const url = requireHttpUrl(params.url);
      const directory = join(evidenceRoot(), new Date().toISOString().replace(/[:.]/g, "-"));
      await mkdir(directory, { recursive: true });
      const evidenceName = safeEvidenceName(params.evidenceName);
      const session = `mr-sentinel-${evidenceName}-${Date.now()}`;
      const cli = configuredPlaywright();
      const withSession = (args: string[]) => [`-s=${session}`, ...args];
      const logs: string[] = [];
      onUpdate?.({ content: [{ type: "text", text: "Running browser acceptance…" }] });
      logs.push(`$ ${cli} -s=${session} open ${url}\n${await run(pi, cli, withSession(["open", url]), directory, signal)}`);
      for (const step of params.steps ?? []) {
        if ((step.action === "click" || step.action === "fill") && !step.ref) throw new Error(`${step.action} requires ref`);
        if ((step.action === "fill" || step.action === "press") && step.value === undefined) throw new Error(`${step.action} requires value`);
        const args = step.action === "snapshot" ? ["snapshot"]
          : step.action === "click" ? ["click", step.ref!]
          : step.action === "fill" ? ["fill", step.ref!, step.value!]
          : ["press", step.value!];
        logs.push(`$ ${cli} -s=${session} ${args.join(" ")}\n${await run(pi, cli, withSession(args), directory, signal)}`);
      }
      const screenshotOutput = await run(pi, cli, withSession(["screenshot"]), directory, signal);
      logs.push(`$ ${cli} -s=${session} screenshot\n${screenshotOutput}`);
      const match = screenshotOutput.match(/\[Screenshot[^\]]*\]\(([^)]+\.png)\)/i);
      if (!match) throw new Error("Playwright CLI did not report a saved PNG screenshot path");
      const screenshot = resolve(directory, match[1]);
      if (!screenshot.startsWith(`${directory}/`)) throw new Error("Playwright CLI reported a screenshot outside the evidence directory");
      await access(screenshot);
      logs.push(`$ ${cli} -s=${session} close\n${await run(pi, cli, withSession(["close"]), directory, signal)}`);
      const logPath = join(directory, `${evidenceName}-playwright.log`);
      await writeFile(logPath, logs.join("\n\n"), "utf8");
      return {
        content: [{ type: "text", text: `Evidence screenshot: ${screenshot}\nCommand log: ${logPath}\n\n${truncate(logs.join("\n\n"))}` }],
        details: { screenshot, logPath, directory },
      };
    },
  });
}
