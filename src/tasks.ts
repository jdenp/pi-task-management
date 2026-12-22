import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DEFAULT_MAX_BYTES, getAgentDir, getShellConfig, truncateTail } from "@earendil-works/pi-coding-agent";

export type TaskStatus = "running" | "done" | "failed" | "killed" | "timed out";

export interface Task {
	id: number;
	command: string;
	cwd: string;
	pid?: number;
	startedAt: number;
	endedAt?: number;
	exitCode?: number;
	status: TaskStatus;
	logPath: string;
	lastOutputAt: number;
	background: boolean;
	killRequested: boolean;
	finalOutputSeen: boolean;
	timeoutSeconds?: number;
	finished: Promise<void>;
}

const CLOSE_GRACE_MS = 200;

function shellEnv(): NodeJS.ProcessEnv {
	const binDir = join(getAgentDir(), "bin");
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const current = process.env[pathKey] ?? "";
	const path = current.split(delimiter).includes(binDir) ? current : [binDir, current].filter(Boolean).join(delimiter);
	return { ...process.env, [pathKey]: path };
}

export function killTree(pid: number, wait = false): void {
	if (process.platform === "win32") {
		const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
		const args = ["/F", "/T", "/PID", String(pid)];
		if (wait) {
			spawnSync(taskkill, args, { stdio: "ignore", windowsHide: true, timeout: 5000 });
			return;
		}
		const child = spawn(taskkill, args, { stdio: "ignore", windowsHide: true });
		child.once("error", () => {});
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
}

export function cleanOutput(text: string): string {
	return text
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\r(?!\n)/g, "\n")
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (hours) return `${hours}h${minutes}m`;
	if (minutes) return `${minutes}m${seconds}s`;
	return `${seconds}s`;
}

export class TaskRegistry {
	private tasks = new Map<number, Task>();
	private nextId = 1;
	private logDir: string;
	private finishListeners: ((task: Task) => void)[] = [];

	constructor(sessionId: string) {
		this.logDir = join(tmpdir(), "pi-task-management", sessionId);
		mkdirSync(this.logDir, { recursive: true });
	}

	onFinish(listener: (task: Task) => void): void {
		this.finishListeners.push(listener);
	}

	get(id: number): Task | undefined {
		return this.tasks.get(id);
	}

	all(): Task[] {
		return [...this.tasks.values()];
	}

	running(): Task[] {
		return this.all().filter((task) => task.status === "running");
	}

	start(command: string, cwd: string, timeoutSeconds?: number): Task {
		const id = this.nextId++;
		const logPath = join(this.logDir, `task-${id}.log`);
		const log = createWriteStream(logPath);
		const shell = getShellConfig();
		const viaStdin = shell.commandTransport === "stdin";
		const viaEnv = shell.commandTransport === "env";
		const env = shellEnv();
		if (viaEnv) env.PI_BASH_COMMAND = command;
		const child = spawn(shell.shell, viaStdin || viaEnv ? shell.args : [...shell.args, command], {
			cwd,
			detached: process.platform !== "win32",
			env,
			stdio: [viaStdin ? "pipe" : "ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		if (viaStdin) {
			child.stdin?.on("error", () => {});
			child.stdin?.end(command);
		}

		let resolveFinished: () => void = () => {};
		const task: Task = {
			id,
			command,
			cwd,
			pid: child.pid,
			startedAt: Date.now(),
			status: "running",
			logPath,
			lastOutputAt: Date.now(),
			background: false,
			killRequested: false,
			finalOutputSeen: false,
			timeoutSeconds,
			finished: new Promise((resolve) => (resolveFinished = resolve)),
		};
		this.tasks.set(id, task);

		const onData = (chunk: Buffer) => {
			task.lastOutputAt = Date.now();
			log.write(chunk);
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);

		let timedOut = false;
		const timeoutTimer =
			timeoutSeconds && timeoutSeconds > 0
				? setTimeout(() => {
						timedOut = true;
						if (child.pid) killTree(child.pid);
					}, timeoutSeconds * 1000)
				: undefined;

		let settled = false;
		const finish = (exitCode: number | undefined, error?: Error) => {
			if (settled) return;
			settled = true;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (error) log.write(`\n${error.message}\n`);
			task.endedAt = Date.now();
			task.exitCode = exitCode;
			if (task.killRequested) task.status = "killed";
			else if (timedOut) task.status = "timed out";
			else task.status = exitCode === 0 ? "done" : "failed";
			log.end(() => {
				resolveFinished();
				for (const listener of this.finishListeners) listener(task);
			});
		};

		child.once("error", (error) => finish(undefined, error));
		// A detached grandchild can hold the pipes open after the shell exits, so do not wait for close forever.
		child.once("exit", (code, signal) => {
			const exitCode = code ?? (signal ? 128 : 1);
			const timer = setTimeout(() => finish(exitCode), CLOSE_GRACE_MS);
			child.once("close", () => {
				clearTimeout(timer);
				finish(exitCode);
			});
		});
		return task;
	}

	kill(task: Task): void {
		if (task.status !== "running") return;
		task.killRequested = true;
		if (task.pid) killTree(task.pid);
	}

	// Blocks until each tree is gone, so it is safe to call while pi is exiting.
	killAll(): void {
		for (const task of this.running()) {
			task.killRequested = true;
			if (task.pid) killTree(task.pid, true);
		}
	}

	output(task: Task): string {
		try {
			return cleanOutput(readFileSync(task.logPath, "utf8"));
		} catch {
			return "";
		}
	}

	tail(task: Task, lines: number): string {
		return truncateTail(this.output(task).trimEnd(), { maxLines: lines, maxBytes: DEFAULT_MAX_BYTES }).content;
	}
}
