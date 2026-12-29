#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { EngineManager, effortNote } from './engine.js';
import { mcpProblem } from './defaults.js';
import type { Task } from './types.js';
import { readFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'syndic-mcp',
  version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
});

const manager = new EngineManager();

function taskInfo(task: Task): Record<string, unknown> {
  return {
    task_id: task.id, status: task.status, engine: task.engine,
    duration_ms: (task.completedAt ?? Date.now()) - task.startedAt,
    requested: task.requested, launch: task.launch, observed: task.observed,
    effort_note: effortNote(task),
    pid: task.pid, termination: task.termination, termination_error: task.terminationError,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

server.tool(
  'syndic_run',
  [
    'Spawn an external AI CLI engine to execute a task.',
    'For Claude/Codex critiques, reviews, and read-only design consultations, use mode=review and yolo=false; syndic saves the final response. OpenCode also supports mode=review, but its helper tools cannot be hidden: the prompt forbids them and a review that calls one is rejected.',
    'Default mode requires the engine to write output and completion files; a response-only exit is a failure.',
    'Default: returns task_id immediately (async). Set wait=true to block until done.',
  ].join(' '),
  {
    engine: z
      .enum(['codex', 'gemini', 'claude', 'opencode'])
      .describe('Which CLI engine to invoke. Use claude for Claude Code CLI.'),
    prompt: z
      .string()
      .min(10)
      .describe('Self-contained task prompt. Be specific — the engine has NO context beyond this.'),
    cwd: z
      .string()
      .optional()
      .describe('Working directory (absolute path, use forward slashes). Defaults to server cwd.'),
    timeout_ms: z
      .number()
      .min(10_000)
      .max(3_600_000)
      .optional()
      .describe('Timeout in ms. Default: 1800000 (30 min). Max: 3600000 (1 hr).'),
    wait: z
      .boolean()
      .optional()
      .describe('If true, block until the task completes or times out. Default: false.'),
    yolo: z
      .boolean()
      .optional()
      .describe(
        'If true, run with no guardrails: Gemini uses --yolo, Codex uses --dangerously-bypass-approvals-and-sandbox. ' +
        'Opencode has no safe/yolo distinction at the CLI level (permissions are enforced via ~/.config/opencode/opencode.json). ' +
        'Claude safe mode uses dontAsk; unapproved operations are denied. ' +
        'Default: false. These engine defaults are not a read-only review boundary.',
      ),
    model: z
      .string()
      .optional()
      .describe(
        'Optional model override for Codex, Gemini, Claude Code, or OpenCode (provider/model). ' +
        'Claude takes an alias or full id as listed by `claude --help`; never invent one. ' +
        'Codex takes the bare slug from its models_cache.json (for example gpt-6-astra), never a nickname or codex/... prefix; ' +
        'an unknown slug is rejected with the valid list. ' +
        'Omit to use the CLI default. For Gemini, do not set this unless the user explicitly requests a model.',
      ),
    reasoning_effort: z
      .string()
      .optional()
      .describe(
        'Optional reasoning effort for Codex or Claude Code (for example max), or model variant for OpenCode. ' +
        'Must be supported by the selected model/provider (Codex checks it against the model\'s supported levels). Omit to use the CLI default. ' +
        'Not supported for Gemini.',
      ),
    skip_git_repo_check: z
      .boolean()
      .optional()
      .describe(
        'Codex only. Set true when the working directory is knowingly not a git repository: without it ' +
        'codex exec refuses to start and the task fails with "Not inside a trusted directory". ' +
        'Whatever the engine writes there is outside revision control and cannot be reviewed or reverted. ' +
        'Default: false. Review mode always sets it; that reviewer is read-only and works in a temporary directory.',
      ),
    call_tag: z
      .string()
      .optional()
      .describe(
        'Optional name for the call, 1-64 letters, digits, underscores or hyphens. While the task runs, its observed model and ' +
        'effort are also written to .syndic/<call_tag>.observed.json, with the task_id, so a watcher of a wait=true call can find them without the task id. ' +
        'Set by a client hook; leave unset otherwise.',
      ),
    mode: z.enum(['default', 'review']).optional().describe('review: controlled read/semantic MCP tools, no shell or report-write tools; syndic captures the final report. Claude/Codex only.'),
    review_inputs: z.array(z.string()).optional().describe('Absolute paths to the factual packet/procedure/evidence the restricted reviewer may read, in addition to tracked source.'),
    review_roslyn: z.object({ command: z.string(), args: z.array(z.string()).optional() }).optional()
      .describe('Optional trusted Roslyn launcher override. By default review mode uses the per-user RoslynMcp installation and asks Roslyn to select the review root. Only semantic tools are exposed; no memory or mutations.'),
    review_skills: z.array(z.string()).optional()
      .describe('Skills the reviewer must read and apply, as "plugin:skill" or "skill". Syndic finds each SKILL.md from the plugin registry and supplies it as a review input; a name it cannot find is reported in review_status and the review still runs. Added to review.skills from ~/.syndic/defaults.json.'),
    review_mcp: z.array(z.object({ name: z.string(), command: z.string(), args: z.array(z.string()).optional(), tools: z.array(z.string()).min(1), path_args: z.record(z.string(), z.array(z.string())).optional() })).optional()
      .describe('Extra MCP servers the reviewer may call, each limited to the tools named in tools (tools their server declares as changing state are not offered). command must be an absolute path. These tools may read any file under cwd and the files in review_inputs. Syndic recognizes locations by argument name and by the shape of the value (absolute path, file: URI, ".."); list in path_args, per tool, every other argument name that carries a file location, and values under those names are always checked. Added to review.mcp from ~/.syndic/defaults.json; an entry with the same name replaces the default.'),
    review_defaults: z.boolean().optional()
      .describe('false ignores ~/.syndic/defaults.json (or the file named by SYNDIC_DEFAULTS) for this call.'),
  },
  async ({ engine, prompt, cwd, timeout_ms, wait, yolo, model, reasoning_effort, skip_git_repo_check, call_tag, mode, review_inputs, review_roslyn, review_skills, review_mcp, review_defaults }) => {
    try {
      if (mode !== 'review' && (review_inputs || review_roslyn || review_skills || review_mcp || review_defaults !== undefined)) throw new Error('Review options require mode=review');
      if (review_mcp) for (const spec of review_mcp) { const problem = mcpProblem(spec); if (problem) throw new Error(`review_mcp: ${problem}`); }
      const task = await manager.run(engine, prompt, cwd, timeout_ms, wait, yolo, model, reasoning_effort,
        mode === 'review' ? { inputs: review_inputs ?? [], roslyn: review_roslyn, skills: review_skills, mcp: review_mcp, defaults: review_defaults } : undefined, skip_git_repo_check, call_tag);

      if (wait && task.status !== 'running') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  ...taskInfo(task),
                  output_content: task.outputContent,
                  result: (task.sentinelContent || task.stdout || 'No output captured').substring(
                    0,
                    50_000,
                  ),
                  error: task.error,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ...taskInfo(task),
                message: 'Task spawned. Use syndic_status to check progress.',
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Error spawning engine: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  },
);

server.tool(
  'syndic_status',
  'Check the status of a syndic task. Returns result content if the task has completed.',
  {
    task_id: z.string().describe('Task ID returned by syndic_run'),
  },
  async ({ task_id }) => {
    const task = await manager.inspectTask(task_id);
    if (!task) {
      return {
        content: [{ type: 'text' as const, text: `Unknown task: ${task_id}` }],
        isError: true,
      };
    }

    const info = taskInfo(task);

    if (task.status !== 'running' && task.status !== 'stopping') {
      info.output_content = task.outputContent;
      info.result = (task.sentinelContent || task.stdout || 'No output').substring(0, 50_000);
      info.error = task.error;
    } else {
      // Show tail of stdout for progress visibility
      const tail = task.stdout.length > 500 ? task.stdout.slice(-500) : task.stdout;
      info.stdout_tail = tail || '(no output yet)';
    }

    return {
      content: [{ type: 'text' as const, text: JSON.stringify(info, null, 2) }],
    };
  },
);

server.tool(
  'syndic_cancel',
  'Stop the task process job and wait for termination evidence. Returns termination state; unknown is not stopped.',
  {
    task_id: z.string().describe('Task ID to cancel'),
  },
  async ({ task_id }) => {
    const success = await manager.cancel(task_id);
    const task = manager.getTask(task_id);
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ accepted: success, ...(task ? taskInfo(task) : { error: 'Unknown task' }) }),
        },
      ],
    };
  },
);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`syndic-mcp failed to start: ${err}\n`);
  process.exit(1);
});

async function shutdown(): Promise<void> {
  await manager.shutdown();
  process.exit(0);
}
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
process.stdin.on('end', () => { void shutdown(); });
