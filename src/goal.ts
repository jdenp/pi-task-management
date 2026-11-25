import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type GoalStatus = "active" | "paused" | "waiting" | "done";

export interface Goal {
	objective: string;
	status: GoalStatus;
	updatedAt: number;
}

export const GOAL_ENTRY = "task-goal";
export const GOAL_MESSAGE = "task-goal";

export function goalPrompt(objective: string): string {
	return [
		`Goal: ${objective}`,
		"",
		"Keep working toward this goal. Call goal_done once every part of it is finished and checked.",
		"If you are waiting on a background task, end your turn. You get a message when it finishes.",
	].join("\n");
}

export function restoreGoal(ctx: ExtensionContext): Goal | undefined {
	let goal: Goal | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === GOAL_ENTRY) goal = (entry.data as Goal | null) ?? undefined;
	}
	return goal;
}

export function saveGoal(pi: ExtensionAPI, goal: Goal | undefined): void {
	pi.appendEntry(GOAL_ENTRY, goal ?? null);
}

export function shortObjective(objective: string, max = 40): string {
	const line = objective.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
