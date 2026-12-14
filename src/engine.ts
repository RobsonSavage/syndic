import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { nanoid } from 'nanoid';
import { launchProcess, type ManagedProcess } from './process.js';
import { parseSentinel } from './sentinel.js';
import { prepareReview, openCodeConfigModel, LiteralToolInvocationError, ReviewEvidenceError, type ReviewOptions, type ReviewLaunch } from './review.js';
import {
  type Task,
  type TaskStatus,
  type EngineType,
  ENGINE_CONFIGS,
  SYNDIC_DIR,
  DEFAULT_TIMEOUT_MS,
  MAX_PROMPT_CHARS,
} from './types.js';

// ---------------------------------------------------------------------------
// ANSI stripping (no external dep)
// ---------------------------------------------------------------------------

function stripAnsi(str: string): string {
  return str
    .replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1B\][^\x07]*\x07/g, '')
    .replace(/\x1B[()][AB012]/g, '');
}

// ---------------------------------------------------------------------------
// Launch banner
// ---------------------------------------------------------------------------

export function effortNote(task: Task): string | undefined {
  if (task.status !== 'completed' || task.observed.reasoning_effort !== null) return undefined;
  const effort = task.launch.reasoning_effort;
  const launch = effort ? `Syndic passed ${effort} to the CLI.` : 'Syndic used the CLI default.';
  return `Task completed successfully. The effective reasoning effort is unknown. ${launch}`;
}

// Codex prints the resolved model and reasoning effort in every mode. A caller
// that omitted both has no other way to see what the CLI actually selected.
function observeCodexBanner(task: Task, stderr: string): void {
  const model = /^model:\s*(\S+)\s*$/m.exec(stderr)?.[1];
  const effort = /^reasoning effort:\s*(\S+)\s*$/m.exec(stderr)?.[1];
  if (model || effort) {
    // The banner prints "none" for an effort nobody set. Codex then runs the turn at the model's default from its own
    // model table (its turn spans showed low for gpt-6.1-sol and medium for gpt-6-luna, the table's values).
    const resolved = effort === 'none' && model && task.launch.reasoning_effort === null ? codexDefaultEffort(model) : undefined;
    task.observed = {
      model: model ?? null,
      reasoning_effort: resolved ?? effort ?? null,
      source: resolved ? 'CLI launch banner, effort from the Codex model table default' : 'CLI launch banner',
    };
  }
}

// Codex's model table: its models_cache.json lists each model's default and supported reasoning levels. Re-read only when the file changes.
// shortcut: a missing or unreadable table leaves the banner value and skips launch validation, when Codex moves the table, update the path.
interface CodexModel { effort?: string; levels: string[]; listed: boolean }
let codexModelTable: { path: string; mtimeMs: number; models: Map<string, CodexModel> } | undefined;

function codexModels(): Map<string, CodexModel> | undefined {
  try {
    const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json');
    const { mtimeMs } = statSync(path);
    if (codexModelTable?.path !== path || codexModelTable.mtimeMs !== mtimeMs) {
      const raw = JSON.parse(readFileSync(path, 'utf8')).models;
      const models = new Map<string, CodexModel>();
      for (const entry of (Array.isArray(raw) ? raw : []) as Array<{ slug?: unknown; default_reasoning_level?: unknown; visibility?: unknown; supported_reasoning_levels?: unknown }>) {
        if (typeof entry.slug !== 'string') continue;
        const levels = (Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [])
          .map((l: { effort?: unknown }) => l?.effort).filter((e): e is string => typeof e === 'string');
        models.set(entry.slug, {
          effort: typeof entry.default_reasoning_level === 'string' ? entry.default_reasoning_level : undefined,
          levels,
          listed: entry.visibility === 'list',
        });
      }
      codexModelTable = { path, mtimeMs, models };
    }
    return codexModelTable.models;
  } catch {
    return undefined;
  }
}

function codexDefaultEffort(model: string): string | undefined {
  return codexModels()?.get(model)?.effort;
}

// A guessed slug ("astra", "codex/astra") otherwise reaches Codex, which rejects it with an account-level message.
// Reject it here with the real slugs and the closest match.
function checkCodexLaunch(model: string | undefined, effort: string | undefined): void {
  const table = model === undefined ? undefined : codexModels();
  if (!table || model === undefined) return;
  const entry = table.get(model);
  if (!entry) {
    const token = (model.split('/').pop() ?? model).toLowerCase();
    const near = [...table].filter(([slug, m]) => m.listed && slug.includes(token)).map(([slug]) => slug);
    const valid = [...table].filter(([, m]) => m.listed).map(([slug]) => slug).join(', ');
    throw new Error(
      `Unknown Codex model "${model}".${near.length ? ` Did you mean ${near.join(' or ')}?` : ''} Valid: ${valid}. ` +
      'Pass the bare slug; the list comes from the Codex models_cache.json.',
    );
  }
  if (effort !== undefined && entry.levels.length && !entry.levels.includes(effort)) {
    throw new Error(`reasoning_effort "${effort}" is not supported by ${model}. Supported: ${entry.levels.join(', ')}.`);
  }
}

// ---------------------------------------------------------------------------
// Prompt file builder
// ---------------------------------------------------------------------------

function buildTaskFile(
  prompt: string,
  sentinelRelPath: string,
  outputRelPath: string,
  workDir: string,
): string {
  return `Working directory: ${workDir}
All relative paths in this file are relative to that directory.

${prompt}

===== COMPLETION PROTOCOL =====
When you have FULLY completed ALL tasks above, perform these two steps IN ORDER:

STEP 1 — Write your findings/results to:
${outputRelPath}

Use this format:
\`\`\`
## Output
(Your findings, results, generated content, or analysis)
\`\`\`

STEP 2 — Write the completion sentinel to:
${sentinelRelPath}

The sentinel MUST use this exact format:

\`\`\`
---
status: completed
---

## Summary
(Brief description of what you accomplished)

## Files Changed
(List each file path and what changed, or "None")

## Issues
(Any problems encountered, or "None")
\`\`\`

RULES:
- If you hit an unrecoverable error, still complete both steps but use \`status: failed\` in the sentinel
- Write the output file (Step 1) BEFORE the sentinel (Step 2)
- Write the sentinel as your ABSOLUTE LAST action
- Do NOT write the sentinel until ALL other work is fully complete
- Use forward slashes in all file paths
===== END COMPLETION PROTOCOL =====
`;
}

// ---------------------------------------------------------------------------
// Engine Manager
// ---------------------------------------------------------------------------

export class EngineManager {
  private tasks = new Map<string, Task>();
  private processes = new Map<string, ManagedProcess>();
  private closed = new Map<string, Promise<void>>();
  private finishing = new Map<string, Promise<void>>();
  private reviews = new Map<string, ReviewLaunch>();
  private streams = new Map<string, { stdout: string; stderr: string }>();
  private reviewRetries = new Map<string, () => Promise<void>>();
  private retrying = new Map<string, Promise<void>>();
  private watchers = new Map<string, FSWatcher>();
  private timeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private waitResolvers = new Map<string, (task: Task) => void>();

  constructor(private launchProcessImpl = launchProcess) { }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  async run(
    engine: EngineType,
    prompt: string,
    cwd?: string,
    timeoutMs?: number,
    wait?: boolean,
    yolo?: boolean,
    model?: string,
    reasoningEffort?: string,
    review?: ReviewOptions,
    skipGitRepoCheck?: boolean,
    callTag?: string,
  ): Promise<Task> {
    if (review && (yolo || (engine !== 'claude' && engine !== 'codex' && engine !== 'opencode'))) {
      throw new Error('Review mode requires Claude, Codex or OpenCode and yolo=false');
    }
    // These values cross cmd.exe: accept identifiers, never shell syntax.
    for (const [name, value] of [['model', model], ['reasoning_effort', reasoningEffort]]) {
      // A blank value is an omission (omitDefault below), not an identifier to check.
      if (value?.trim() && !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value.trim())) {
        throw new Error(`Invalid ${name}: expected a model or effort identifier.`);
      }
    }
    // The tag becomes a file name beside the task's own files.
    if (callTag !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(callTag)) {
      throw new Error('Invalid call_tag: expected 1-64 letters, digits, underscores or hyphens.');
    }
    // Callers read "omit to use the CLI default" and send the word instead.
    // Forwarded as an identifier it reaches the provider, which rejects it
    // with a 400. Treat it as the omission it was meant to be; `requested`
    // still records what the caller asked for.
    const omitDefault = (value?: string) => !value?.trim() || value.trim().toLowerCase() === 'default' ? undefined : value.trim();
    // OpenCode review mode loads no user config, so an omitted model comes from the config's top-level "model".
    const launchModel = omitDefault(model) ?? (review && engine === 'opencode' ? await openCodeConfigModel() : undefined);
    // OpenCode can only receive a variant as part of --model.
    const launchEffort = engine === 'opencode' && !launchModel ? undefined : omitDefault(reasoningEffort);
    if (launchEffort !== undefined && engine === 'gemini') {
      throw new Error(`reasoning_effort is not supported for ${engine}.`);
    }
    if (engine === 'codex') checkCodexLaunch(launchModel, launchEffort);
    if (skipGitRepoCheck && engine !== 'codex') {
      throw new Error(`skip_git_repo_check is not supported for ${engine}.`);
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new Error(
        `Prompt too large: ${prompt.length.toLocaleString()} chars exceeds limit of ${MAX_PROMPT_CHARS.toLocaleString()}. ` +
          'Break the task into smaller pieces to ensure the completion protocol is not truncated.',
      );
    }

    const taskId = nanoid(10);
    const workDir = resolve(cwd || process.cwd());
    const syndicDir = join(workDir, SYNDIC_DIR);
    const sentinelFile = `${taskId}.md`;
    // Absolute paths used only by the orchestrator (fs operations, watcher).
    const promptFileAbsPath = join(syndicDir, `${taskId}.prompt`);
    const timeout = timeoutMs || DEFAULT_TIMEOUT_MS;

    // Relative paths are embedded in strings passed to the engine.
    // Using relative paths avoids cmd.exe metacharacter injection: if workDir
    // contains '&', '|', '<', '>' etc., an absolute path embedded in the boot
    // prompt arg could break cmd.exe parsing. Relative paths contain only the
    // safe characters produced by nanoid (A-Za-z0-9_-) and the known-safe
    // SYNDIC_DIR name.
    const sentinelRelPath = `${SYNDIC_DIR}/${sentinelFile}`;
    const outputRelPath = `${SYNDIC_DIR}/${taskId}.output.md`;
    const promptRelPath = `${SYNDIC_DIR}/${taskId}.prompt`;

    // Ensure .syndic directory exists
    await mkdir(syndicDir, { recursive: true });

    // Write full task (with completion protocol) to a prompt file.
    // The CLI receives a short boot prompt pointing at this file.
    // This avoids cmd.exe arg-length limits and escaping nightmares.
    const taskContent = buildTaskFile(prompt, sentinelRelPath, outputRelPath, workDir);
    await writeFile(promptFileAbsPath, taskContent, 'utf-8');

    const bootPrompt = [
      `Read and execute the task defined in: ${promptRelPath}`,
      'Follow ALL instructions in that file exactly, including the completion protocol at the end.',
      'Start immediately. Do not ask for confirmation.',
    ].join('. ');

    const reviewer = review ? await prepareReview(engine, workDir, prompt, review,
      join(syndicDir, `${taskId}.review-evidence.jsonl`), launchModel) : undefined;
    if (reviewer) this.reviews.set(taskId, reviewer);

    // --- task record ---
    const task: Task = {
      id: taskId,
      engine,
      status: 'running',
      prompt,
      cwd: workDir,
      stdout: '',
      sentinelContent: null,
      outputContent: null,
      startedAt: Date.now(),
      completedAt: null,
      pid: null,
      error: null,
      termination: 'running',
      terminationError: null,
      requested: { model: model ?? null, reasoning_effort: reasoningEffort ?? null },
      launch: { model: launchModel ?? null, reasoning_effort: launchEffort ?? null, mode: reviewer ? 'review' : yolo ? 'unrestricted' : 'default' },
      observed: { model: null, reasoning_effort: null, source: null },
      callTag,
    };
    this.tasks.set(taskId, task);

    // --- launch through the Windows process-job supervisor ---
    const config = ENGINE_CONFIGS[engine];
    const baseModeArgs = yolo ? config.yoloArgs : config.safeArgs;
    // OpenCode 2 has no --dir and uses the process cwd, and takes the variant inside --model.
    // Codex refuses an untracked working directory unless the caller states it
    // knows the engine will write files no revision control can undo. Review
    // mode carries its own copy of the flag: it works in a temporary directory.
    const modeArgs = engine !== 'opencode' && skipGitRepoCheck ? [...baseModeArgs, '--skip-git-repo-check'] : baseModeArgs;
    const promptArgs = config.promptFlag ? [config.promptFlag, bootPrompt] : [bootPrompt];
    const modelArgs = launchModel === undefined ? []
      : ['--model', engine === 'opencode' && launchEffort !== undefined ? `${launchModel}#${launchEffort}` : launchModel];
    const effortArgs = launchEffort === undefined || engine === 'opencode' ? [] : engine === 'codex'
      ? ['-c', `model_reasoning_effort=${launchEffort}`]
      : [engine === 'claude' ? '--effort' : '--variant', launchEffort];
    const spawnArgs = reviewer ? [...reviewer.args.slice(0, -1), ...modelArgs, ...effortArgs, reviewer.args.at(-1)!]
      : [...modeArgs, ...modelArgs, ...effortArgs, ...promptArgs];

    process.stderr.write(
      `[INFO] Starting ${engine} task ${taskId}; model=${launchModel ?? 'CLI default'}; ` +
      `reasoning_effort=${launchEffort ?? 'CLI default'}\n`,
    );

    let managed: ManagedProcess;
    try {
      managed = await this.launchProcessImpl(config.command, spawnArgs, reviewer?.cwd ?? workDir, reviewer?.env ?? {
        ...process.env,
        // Prevent MSYS2 from mangling paths passed as arguments
        MSYS2_ARG_CONV_EXCL: '*',
        ...config.env,
      }, join(syndicDir, `${taskId}.launch.json`));
    } catch (error) {
      await reviewer?.cleanup();
      this.reviews.delete(taskId);
      this.tasks.delete(taskId);
      throw error;
    }
    this.attachProcess(task, managed, syndicDir);
    if (reviewer) {
      this.reviewRetries.set(taskId, async () => {
        await reviewer.reset();
        if (task.status !== 'running') return;
        const retryArgs = [...spawnArgs.slice(0, -1), spawnArgs.at(-1) +
          '. The previous attempt did not produce a verified review report. ' +
          'Use native tool calls to invoke the available tools and wait for their results. ' +
          'Call review_status, read every line of task.prompt, then read the relevant supplied inputs. ' +
          'Do not print XML or JSON as a substitute for invoking a tool. Complete the review and return the report.'];
        const retry = await this.launchProcessImpl(config.command, retryArgs, reviewer.cwd, reviewer.env,
          join(syndicDir, `${taskId}.retry.launch.json`));
        // Register even if cancellation arrived during launch. The finisher waits
        // for this operation, then stops the newly registered process job.
        task.observed = { model: null, reasoning_effort: null, source: null };
        this.attachProcess(task, retry, syndicDir);
      });
    }

    // --- watch for sentinel file ---
    if (!reviewer) this.startSentinelWatch(taskId, syndicDir, sentinelFile);

    // One timeout covers both attempts.
    const timer = setTimeout(() => {
      if (task.status === 'running') {
        void this.completeTask(taskId, 'timed_out', null, null, `Timed out after ${timeout}ms`);
      }
    }, timeout);
    this.timeouts.set(taskId, timer);

    // --- optional synchronous wait ---
    if (wait) {
      if (task.status !== 'running') return task;
      return new Promise<Task>((res) => {
        this.waitResolvers.set(taskId, res);
      });
    }

    return task;
  }

  private attachProcess(task: Task, managed: ManagedProcess, syndicDir: string): void {
    const taskId = task.id;
    const proc = managed.proc;
    proc.stdout?.setEncoding?.('utf8');
    proc.stderr?.setEncoding?.('utf8');
    this.processes.set(taskId, managed);
    const streams = { stdout: '', stderr: '' };
    this.streams.set(taskId, streams);

    // --- collect stdout / stderr ---
    proc.stdout?.on('data', (chunk: Buffer) => {
      task.stdout += chunk.toString();
      streams.stdout += chunk.toString();
      this.observeLive(task, syndicDir);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      task.stdout += chunk.toString();
      streams.stderr += chunk.toString();
      this.observeLive(task, syndicDir);
    });

    // --- process lifecycle ---
    this.closed.set(taskId, new Promise<void>(resolveClosed => {
      proc.once('close', () => {
        resolveClosed();
        void managed.receipt().then(receipt => {
          if (this.processes.get(taskId) !== managed) return;
          task.pid = receipt?.pid ?? null;
          if (task.status === 'running') {
            void this.handleProcessExit(taskId, receipt?.exit_code ?? null, join(syndicDir, `${taskId}.md`), syndicDir);
          }
        });
      });
    }));
    proc.on('error', (err) => {
      if (this.processes.get(taskId) === managed) {
        void this.completeTask(taskId, 'failed', null, null, `Spawn error: ${err.message}`);
      }
    });
  }

  // The CLI states its model in the first second, so a running task records it then and not only at exit.
  // <taskId>.observed.json beside the receipt carries it to watchers that cannot call syndic_status (they read files).
  // Codex prints the model and the effort on separate banner lines, so it keeps observing until it has both.
  private observeLive(task: Task, syndicDir: string): void {
    const { model, reasoning_effort: effort } = task.observed;
    if (model !== null && (task.engine !== 'codex' || effort !== null)) return;
    this.observeLaunch(task);
    if (task.observed.model === model && task.observed.reasoning_effort === effort) return;
    // A wait=true caller gets no task id until the task ends, so the file is also written under the tag it chose.
    // The tagged copy names the task as well, so that caller can follow the task's receipt if its call is moved to the background.
    for (const name of [task.id, task.callTag]) {
      if (!name) continue;
      const body = JSON.stringify(name === task.id ? task.observed : { ...task.observed, task_id: task.id });
      void writeFile(join(syndicDir, `${name}.observed.json`), body, 'utf8').catch(() => {});
    }
  }

  private observeLaunch(task: Task): void {
    const streams = this.streams.get(task.id);
    if (!streams) return;
    this.reviews.get(task.id)?.observe(task, streams.stdout, streams.stderr);
    if (task.engine === 'codex') observeCodexBanner(task, streams.stderr);
  }

  getTask(taskId: string): Task | undefined {
    return this.tasks.get(taskId);
  }

  async inspectTask(taskId: string): Promise<Task | undefined> {
    const task = this.tasks.get(taskId);
    const receipt = await this.processes.get(taskId)?.receipt();
    if (task && receipt) task.pid = receipt.pid;
    return task;
  }

  async cancel(taskId: string): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task || task.termination === 'stopped') return false;
    await this.completeTask(taskId, 'cancelled', null, null, 'Cancelled by user');
    return true;
  }

  async shutdown(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [taskId, task] of this.tasks) {
      if (task.termination !== 'stopped') {
        pending.push(this.completeTask(taskId, 'cancelled', null, null, 'Server shutting down'));
      }
    }
    await Promise.all(pending);
  }

  // -----------------------------------------------------------------------
  // Sentinel file watcher
  // -----------------------------------------------------------------------

  private startSentinelWatch(taskId: string, dir: string, filename: string): void {
    try {
      const watcher = watch(dir, (event, changed) => {
        // 'rename' fires when a new file is created on Windows (NTFS)
        if (changed === filename) {
          // Brief delay so the engine finishes writing
          setTimeout(() => this.readSentinel(taskId, join(dir, filename), dir), 500);
        }
      });
      this.watchers.set(taskId, watcher);
    } catch {
      // Non-fatal — process exit handler is the fallback
    }
  }

  private async readOutputFile(syndicDir: string, taskId: string): Promise<string | null> {
    try {
      return await readFile(join(syndicDir, `${taskId}.output.md`), 'utf-8');
    } catch {
      return null;
    }
  }

  private async readSentinel(taskId: string, sentinelPath: string, syndicDir: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return;

    try {
      const content = await readFile(sentinelPath, 'utf-8');
      const status = parseSentinel(content);
      if (!status) return;
      const output = await this.readOutputFile(syndicDir, taskId);
      if (output === null) return;
      await this.completeTask(taskId, status, content, output, null);
    } catch {
      // File not fully written yet — process exit handler will retry
    }
  }

  // -----------------------------------------------------------------------
  // Process exit
  // -----------------------------------------------------------------------

  private async handleProcessExit(
    taskId: string,
    code: number | null,
    sentinelFilePath: string,
    syndicDir: string,
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return;

    const reviewer = this.reviews.get(taskId);
    if (reviewer) {
      this.observeLaunch(task);
      try {
        if (code !== 0) throw new Error(`Review CLI exited with code ${code}`);
        const output = await reviewer.result();
        if (task.status !== 'running') return;
        const sentinel = '---\nstatus: completed\n---\n\n## Summary\nReview report captured by syndic.\n';
        await writeFile(join(syndicDir, `${taskId}.output.md`), output, 'utf8');
        await writeFile(sentinelFilePath, sentinel, 'utf8');
        await this.completeTask(taskId, 'completed', sentinel, output, null);
      } catch (error) {
        if (task.status !== 'running') return;
        if (error instanceof LiteralToolInvocationError || error instanceof ReviewEvidenceError) {
          try {
            const retry = this.reviewRetries.get(taskId);
            await writeFile(join(syndicDir, `${taskId}.attempt-${retry ? 1 : 2}.invalid-output.md`), error.output, 'utf8');
            const receipt = await this.processes.get(taskId)?.receipt();
            if (task.status !== 'running') return;
            if (retry && receipt?.termination === 'stopped') {
              this.reviewRetries.delete(taskId);
              const warning = `[WARN] Review task ${taskId}: ${error.message} Retrying once with native tool instructions.\n`;
              process.stderr.write(warning);
              task.stdout += warning;
              const pending = retry();
              this.retrying.set(taskId, pending);
              try { await pending; } finally { this.retrying.delete(taskId); }
              return;
            }
          } catch (retryError) {
            error = retryError;
          }
        }
        if (task.status !== 'running') return;
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[ERROR] Review task ${taskId}: ${message}\n`);
        await this.completeTask(taskId, 'failed', null, null, message);
      }
      return;
    }

    // Small delay for sentinel file to be flushed to disk
    await new Promise((r) => setTimeout(r, 500));

    // Try reading sentinel even if watcher missed it
    try {
      const content = await readFile(sentinelFilePath, 'utf-8');
      const status = parseSentinel(content);
      const output = await this.readOutputFile(syndicDir, taskId);
      await this.completeTask(taskId, status && output !== null ? status : 'failed', content, output,
        !status ? 'Invalid or incomplete sentinel frontmatter' : output === null ? 'Missing output artifact' : null);
      return;
    } catch {
      // No sentinel file
    }

    // A clean CLI exit does not establish completion of the requested task.
    await this.completeTask(taskId, 'failed', null, await this.readOutputFile(syndicDir, taskId),
      `Process exited with code ${code} without a readable completion sentinel. ` +
      'For Claude/Codex critiques or consultations that prohibit file writes, use mode=review; syndic captures the final response.');
  }

  // -----------------------------------------------------------------------
  // Task lifecycle
  // -----------------------------------------------------------------------

  private completeTask(
    taskId: string,
    status: TaskStatus,
    sentinel: string | null,
    output: string | null,
    error: string | null,
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || task.termination === 'stopped') return Promise.resolve();
    const current = this.finishing.get(taskId);
    if (current) return current;
    const finish = this.finishTask(task, status, sentinel, output, error);
    this.finishing.set(taskId, finish);
    void finish.finally(() => this.finishing.delete(taskId));
    return finish;
  }

  private async finishTask(task: Task, status: TaskStatus, sentinel: string | null,
    output: string | null, error: string | null): Promise<void> {
    const taskId = task.id;
    task.status = 'stopping';
    task.termination = 'stopping';
    process.stderr.write(`[INFO] Stopping task ${taskId}; outcome=${status}\n`);
    this.cleanup(taskId);
    // Cancellation can arrive while the replacement process is being launched.
    // Wait until it is registered so this stop cannot leave it running.
    try { await this.retrying.get(taskId); } catch { /* launch failure is handled by the caller */ }
    this.reviewRetries.delete(taskId);
    const managed = this.processes.get(taskId);
    managed?.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.closed.get(taskId) ?? Promise.resolve(),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 15_000); })]);
    if (timer) clearTimeout(timer);
    const receipt = await managed?.receipt();
    this.observeLaunch(task);
    task.pid = receipt?.pid ?? null;
    task.termination = receipt?.termination === 'stopped' ? 'stopped' : 'unknown';
    task.terminationError = task.termination === 'stopped' ? null : 'Supervisor did not confirm an empty process job';
    task.status = task.termination === 'stopped' ? status : 'failed';
    task.sentinelContent = sentinel;
    task.outputContent = output;
    task.error = error;
    task.completedAt = Date.now();
    task.stdout = stripAnsi(task.stdout);

    if (task.termination === 'stopped') {
      this.processes.delete(taskId);
      this.closed.delete(taskId);
      try { await this.reviews.get(taskId)?.cleanup(); }
      catch (cleanupError) {
        task.error = [task.error, `Review artifact cleanup failed: ${String(cleanupError)}`].filter(Boolean).join('; ');
        process.stderr.write(`[WARN] ${task.error}\n`);
      }
      this.reviews.delete(taskId);
      this.streams.delete(taskId);
    }
    process.stderr.write(`[${task.terminationError ? 'ERROR' : 'INFO'}] Task ${taskId}: ${task.status}; termination=${task.termination}\n`);

    const resolver = this.waitResolvers.get(taskId);
    if (resolver) {
      resolver(task);
      this.waitResolvers.delete(taskId);
    }
  }

  private cleanup(taskId: string): void {
    const watcher = this.watchers.get(taskId);
    if (watcher) {
      try { watcher.close(); } catch { /* */ }
    }
    this.watchers.delete(taskId);

    const timeout = this.timeouts.get(taskId);
    if (timeout) clearTimeout(timeout);
    this.timeouts.delete(taskId);
  }
}
