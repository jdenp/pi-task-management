import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface Settings {
	autoBackgroundSeconds: number;
	checkInMinutes: number;
	goalIdleLimit: number;
}

const DEFAULTS: Settings = {
	autoBackgroundSeconds: 30,
	checkInMinutes: 10,
	goalIdleLimit: 3,
};

export const SETTINGS_FILE = "task-management.json";

export function loadSettings(): Settings {
	const path = join(getAgentDir(), SETTINGS_FILE);
	let raw: Record<string, unknown> = {};
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return { ...DEFAULTS };
	}
	const settings = { ...DEFAULTS };
	for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
		const value = raw[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) settings[key] = value;
	}
	return settings;
}
