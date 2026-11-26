import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateTail } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { goalPrompt, GOAL_MESSAGE, restoreGoal, saveGoal, shortObjective, type Goal } from "./src/goal.ts";
import { loadSettings } from "./src/settings.ts";
import { formatDuration, TaskRegistry, type Task } from "./src/tasks.ts";

const STATUS_KEY = "task-management";
const TASK_DONE = "task-done";
const TASK_CHECK_IN = "task-check-in";
const GOAL_TOOL = "goal_done";
const PROGRESS_MS = 1000;
const MESSAGE_TAIL_LINES = 30;
const CHECK_IN_TAIL_LINES = 15;
const FINISH_BATCH_MS = 3000;

function text(value: string) {
	return [{ type: "text" as const, text: value }];
}

export default function piTaskManagement(pi: ExtensionAPI) {
	const settings = loadSettings();
	let currentRegistry: TaskRegistry | undefined;
	let ctxRef: ExtensionContext | undefined;
	let goal: Goal | undefined;
	let continuedByGoal = false;
	let toolsSinceContinue = false;
	let idleContinues = 0;
	const checkInTimers = new Map<number, NodeJS.Timeout>();
	let finishedBatch: Task[] = [];
	let finishedTimer: NodeJS.Timeout | undefined;

	const tasks = (): TaskRegistry => {
		if (!currentRegistry) throw new Error("pi-task-management is not ready: no session has started");
		return currentRegistry;
	};

	const updateStatus = () => {
		if (!ctxRef?.hasUI) return;
		const parts: string[] = [];
		if (goal && goal.status !== "done") parts.push(`goal ${goal.status}: ${shortObjective(goal.objective)}`);
		const running = currentRegistry?.running().length ?? 0;
		if (running) parts.push(`${running} task${running === 1 ? "" : "s"} running`);
		ctxRef.ui.setStatus(STATUS_KEY, parts.length ? parts.join(" · ") : undefined);
	};

	const syncGoalTool = () => {
		const open = !!goal && goal.status !== "done";
		const active = pi.getActiveTools().filter((name) => name !== GOAL_TOOL);
		pi.setActiveTools(open ? [...active, GOAL_TOOL] : active);
	};

	const setGoal = (next: Goal | undefined) => {
		goal = next;
		saveGoal(pi, goal);
		syncGoalTool();
		updateStatus();
	};

	const taskLine = (task: Task) => {
		const ran = formatDuration((task.endedAt ?? Date.now()) - task.startedAt);
		const exit = task.exitCode !== undefined && task.status !== "running" ? `, exit ${task.exitCode}` : "";
		return `task ${task.id} ${task.status} (${ran}${exit}): ${task.command}`;
	};

	const stopCheckIns = (task: Task) => {
		const timer = checkInTimers.get(task.id);
		if (timer) clearInterval(timer);
		checkInTimers.delete(task.id);
	};

	const checkIn = (task: Task) => {
		if (task.status !== "running") return stopCheckIns(task);
		// A busy agent sees the task anyway, and a queued check-in would go stale before it is read.
		if (!ctxRef?.isIdle()) return;
		const quiet = formatDuration(Date.now() - task.lastOutputAt);
		pi.sendMessage(
			{
				customType: TASK_CHECK_IN,
				content: [
					`Check-in: ${taskLine(task)}`,
					`Last output ${quiet} ago:`,
					tasks().tail(task, CHECK_IN_TAIL_LINES) || "(no output yet)",
					"",
					"Check it is going OK. If it is, end your turn. Stop it with task_kill if it is stuck.",
				].join("\n"),
				display: true,
				details: { id: task.id },
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	};

	const moveToBackground = (task: Task) => {
		task.background = true;
		if (settings.checkInMinutes > 0) {
			const timer = setInterval(() => checkIn(task), settings.checkInMinutes * 60_000);
			timer.unref?.();
			checkInTimers.set(task.id, timer);
		}
		updateStatus();
	};

	const flushFinished = () => {
		finishedTimer = undefined;
		const batch = finishedBatch.filter((task) => !task.finalOutputSeen);
		finishedBatch = [];
		if (!batch.length || !currentRegistry) return;
		const registry = currentRegistry;
		pi.sendMessage(
			{
				customType: TASK_DONE,
				content: batch
					.map((task) =>
						[`Finished: ${taskLine(task)}`, registry.tail(task, MESSAGE_TAIL_LINES) || "(no output)", `Full log: ${task.logPath}`].join("\n"),
					)
					.join("\n\n"),
				display: true,
				details: { ids: batch.map((task) => task.id) },
			},
			// steer reaches a busy model between tool calls; a followUp would wait until it stops.
			{ triggerTurn: true, deliverAs: "steer" },
		);
	};

	const onTaskFinished = (task: Task) => {
		stopCheckIns(task);
		updateStatus();
		if (!task.background || task.killRequested) return;
		finishedBatch.push(task);
		finishedTimer ??= setTimeout(flushFinished, FINISH_BATCH_MS);
	};

	pi.on("session_start", (_event, ctx) => {
		ctxRef = ctx;
		currentRegistry = new TaskRegistry(ctx.sessionManager.getSessionId());
		currentRegistry.onFinish(onTaskFinished);
		goal = restoreGoal(ctx);
		syncGoalTool();
		continuedByGoal = false;
		idleContinues = 0;
		updateStatus();
	});

	const shutdown = () => {
		for (const timer of checkInTimers.values()) clearInterval(timer);
		checkInTimers.clear();
		if (finishedTimer) clearTimeout(finishedTimer);
		finishedTimer = undefined;
		finishedBatch = [];
		currentRegistry?.killAll();
		currentRegistry = undefined;
		ctxRef = undefined;
		process.off("exit", shutdown);
	};
	pi.on("session_shutdown", shutdown);
	process.once("exit", shutdown);

	pi.registerTool({
		name: "bash",
		label: "bash",
		description: [
			`Run a bash command in the current working directory. Returns stdout and stderr, truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB.`,
			settings.autoBackgroundSeconds > 0
				? `A command still running after ${settings.autoBackgroundSeconds}s moves to the background, and you get a message when it finishes.`
				: "",
			"Set background to true to start it in the background straight away.",
		]
			.filter(Boolean)
			.join(" "),
		promptSnippet:
			settings.autoBackgroundSeconds > 0
				? `Execute bash commands. Any command still running after ${settings.autoBackgroundSeconds}s moves to the background on its own`
				: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: [
			...(settings.autoBackgroundSeconds > 0
				? [
						`bash returns after ${settings.autoBackgroundSeconds}s at most: a longer command keeps running as a background task and a message arrives when it finishes. Never sleep or poll waiting for it; do other work or end your turn.`,
					]
				: []),
		],
		parameters: Type.Object({
			command: Type.String({ description: "Bash command to execute" }),
			timeout: Type.Optional(
				Type.Number({
					description: "Kill the command after this many seconds. Not how long to wait: leave it out for builds and other long commands",
				}),
			),
			background: Type.Optional(Type.Boolean({ description: "Start in the background and return at once" })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const registry = tasks();
			const task = registry.start(params.command, ctx.cwd, params.timeout);
			// Local models sometimes send the flag as the string "True" or "false".
			if (String(params.background).toLowerCase() === "true") {
				moveToBackground(task);
				return {
					content: text(`Started task ${task.id} in the background. You get a message when it finishes. Use task_output to look at it.`),
					details: {},
				};
			}

			const autoMs = settings.autoBackgroundSeconds * 1000;
			let autoTimer: NodeJS.Timeout | undefined;
			let progressTimer: NodeJS.Timeout | undefined;
			let onAbort: (() => void) | undefined;
			const outcome = await new Promise<"finished" | "background" | "aborted">((resolve) => {
				task.finished.then(() => resolve("finished"));
				if (autoMs > 0) autoTimer = setTimeout(() => resolve("background"), autoMs);
				onAbort = () => resolve("aborted");
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
				if (onUpdate) {
					progressTimer = setInterval(() => {
						onUpdate({ content: text(registry.tail(task, 20)), details: {} });
					}, PROGRESS_MS);
				}
			});
			if (autoTimer) clearTimeout(autoTimer);
			if (progressTimer) clearInterval(progressTimer);
			if (onAbort) signal?.removeEventListener("abort", onAbort);

			if (outcome === "background") {
				moveToBackground(task);
				return {
					content: text(
						[
							`Still running after ${settings.autoBackgroundSeconds}s, moved to the background as task ${task.id}.`,
							"Output so far:",
							registry.tail(task, 20) || "(no output yet)",
							"",
							"You get a message when it finishes. Do other work or end your turn.",
						].join("\n"),
					),
					details: {},
				};
			}

			if (outcome === "aborted") {
				registry.kill(task);
				await task.finished;
				throw new Error(`${registry.tail(task, 50)}\n\nCommand aborted`.trim());
			}

			const full = registry.output(task).trimEnd();
			const truncation = truncateTail(full, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
			let result = truncation.content || "(no output)";
			if (truncation.truncated) {
				result += `\n\n[Showing the last ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full output: ${task.logPath}]`;
			}
			if (task.status === "timed out") throw new Error(`${result}\n\nCommand timed out after ${params.timeout} seconds`);
			if (task.status !== "done") throw new Error(`${result}\n\nCommand exited with code ${task.exitCode}`);
			return {
				content: text(result),
				details: truncation.truncated ? { truncation, fullOutputPath: task.logPath } : {},
			};
		},
	});

	pi.registerTool({
		name: "task_output",
		label: "task output",
		description: "List background tasks. With an id, show that task's status and recent output.",
		parameters: Type.Object({
			id: Type.Optional(Type.Number({ description: "Task id" })),
			lines: Type.Optional(Type.Number({ description: "Lines of output to show, default 40" })),
		}),
		async execute(_toolCallId, params) {
			const registry = tasks();
			if (params.id === undefined) {
				const all = registry.all().filter((task) => task.background);
				return { content: text(all.length ? all.map(taskLine).join("\n") : "No background tasks."), details: {} };
			}
			const task = registry.get(params.id);
			if (!task) throw new Error(`No task ${params.id}`);
			if (task.status !== "running") task.finalOutputSeen = true;
			const quiet = task.status === "running" ? `\nLast output ${formatDuration(Date.now() - task.lastOutputAt)} ago` : "";
			const output = registry.tail(task, params.lines ?? 40) || "(no output yet)";
			return { content: text(`${taskLine(task)}${quiet}\n\n${output}\n\nFull log: ${task.logPath}`), details: {} };
		},
	});

	pi.registerTool({
		name: "task_kill",
		label: "task kill",
		description: "Stop a background task and everything it started.",
		parameters: Type.Object({ id: Type.Number({ description: "Task id" }) }),
		async execute(_toolCallId, params) {
			const registry = tasks();
			const task = registry.get(params.id);
			if (!task) throw new Error(`No task ${params.id}`);
			if (task.status !== "running") return { content: text(`Task ${task.id} already ${task.status}.`), details: {} };
			registry.kill(task);
			await task.finished;
			return { content: text(`Stopped ${taskLine(task)}`), details: {} };
		},
	});

	pi.registerTool({
		name: GOAL_TOOL,
		label: "goal done",
		defaultActive: false,
		description: "Mark the current /goal done. Call it only when every part of the goal is finished and checked.",
		parameters: Type.Object({ summary: Type.String({ description: "What was done and how it was checked" }) }),
		async execute(_toolCallId, params) {
			if (!goal || goal.status === "done") return { content: text("There is no active goal."), details: {} };
			setGoal({ ...goal, status: "done", updatedAt: Date.now() });
			if (ctxRef?.hasUI) ctxRef.ui.notify(`Goal done: ${shortObjective(goal.objective, 80)}`, "info");
			return { content: text(`Goal marked done: ${params.summary}`), details: {} };
		},
	});

	pi.registerCommand("goal", {
		description: "Set a goal pi keeps working toward: /goal <objective> | pause | resume | clear",
		handler: async (args, ctx) => {
			const arg = args.trim();
			const now = Date.now();
			if (!arg) {
				ctx.ui.notify(goal ? `Goal ${goal.status}: ${goal.objective}` : "No goal set. Use /goal <objective>.", "info");
				return;
			}
			if (arg === "clear") {
				setGoal(undefined);
				ctx.ui.notify("Goal cleared.", "info");
				return;
			}
			if (arg === "pause" || arg === "resume") {
				if (!goal || goal.status === "done") {
					ctx.ui.notify("No goal to change.", "warning");
					return;
				}
				setGoal({ ...goal, status: arg === "pause" ? "paused" : "active", updatedAt: now });
				idleContinues = 0;
				continuedByGoal = false;
				if (arg === "resume" && ctx.isIdle()) {
					pi.sendMessage({ customType: GOAL_MESSAGE, content: goalPrompt(goal.objective), display: true }, { triggerTurn: true });
				}
				return;
			}
			setGoal({ objective: arg, status: "active", updatedAt: now });
			idleContinues = 0;
			continuedByGoal = false;
			if (ctx.isIdle()) {
				pi.sendMessage({ customType: GOAL_MESSAGE, content: goalPrompt(arg), display: true }, { triggerTurn: true });
			}
		},
	});

	pi.on("before_agent_start", (event) => {
		const fromGoal = event.messageType === "custom" && event.message.customType === GOAL_MESSAGE;
		if (fromGoal) return;
		// A user message or a task message is new information, so the goal gets a fresh run of nudges.
		idleContinues = 0;
		continuedByGoal = false;
		if (event.messageType === "user" && goal?.status === "waiting") setGoal({ ...goal, status: "active", updatedAt: Date.now() });
	});

	pi.on("tool_execution_start", () => {
		toolsSinceContinue = true;
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (!goal || goal.status !== "active") return;
		if (event.outcome !== "completed" || event.continue || ctx.hasPendingMessages()) return;
		// A running task wakes the session itself when it finishes or checks in.
		if (currentRegistry?.running().some((task) => task.background)) return;
		if (continuedByGoal) idleContinues = toolsSinceContinue ? 0 : idleContinues + 1;
		if (idleContinues >= settings.goalIdleLimit) {
			setGoal({ ...goal, status: "waiting", updatedAt: Date.now() });
			if (ctx.hasUI) ctx.ui.notify("Goal waiting: no progress after repeated nudges. Reply or /goal resume to continue.", "warning");
			continuedByGoal = false;
			return;
		}
		continuedByGoal = true;
		toolsSinceContinue = false;
		return {
			entries: [...event.entries, { type: "custom_message", customType: GOAL_MESSAGE, content: goalPrompt(goal.objective), display: true }],
			continue: true,
		};
	});
}
