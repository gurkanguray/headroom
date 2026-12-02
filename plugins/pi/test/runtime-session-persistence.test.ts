import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG, type HeadroomConfig } from "../src/config.js";
import * as sessionSavings from "../src/session-savings.js";
import type { WorkerClient } from "../src/worker.js";

vi.mock("../src/session-savings.js", async () => {
	const actual = await vi.importActual<typeof import("../src/session-savings.js")>(
		"../src/session-savings.js",
	);
	return {
		...actual,
		saveSessionSavings: vi.fn(actual.saveSessionSavings),
	};
});

function config(overrides: Partial<HeadroomConfig> = {}): HeadroomConfig {
	return {
		...DEFAULT_CONFIG,
		protectedTools: [...DEFAULT_CONFIG.protectedTools],
		...overrides,
	};
}

function context(sessionFile?: string): ExtensionContext {
	return {
		mode: "tui",
		hasUI: false,
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
		},
		model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 100_000 },
		sessionManager: sessionFile
			? { getSessionFile: () => sessionFile }
			: undefined,
	} as unknown as ExtensionContext;
}

function client(): WorkerClient {
	return {
		checkHealth: vi.fn().mockResolvedValue(true),
		compress: vi.fn(),
		retrieve: vi.fn(),
	};
}

afterEach(() => {
	vi.clearAllMocks();
});

describe("runtime session persistence", () => {
	it("awaits delayed shutdown writes before a new runtime restores", async () => {
		const { HeadroomRuntime } = await import("../src/runtime.js");
		const directory = await mkdtemp(join(tmpdir(), "headroom-pi-persist-"));
		const sessionFile = join(directory, "chat.jsonl");
		await writeFile(sessionFile, "{}\n");

		const actual = await vi.importActual<typeof import("../src/session-savings.js")>(
			"../src/session-savings.js",
		);
		let releaseWrite: (() => void) | undefined;
		const writeStarted = new Promise<void>((resolve) => {
			vi.mocked(sessionSavings.saveSessionSavings).mockImplementation(
				async (file, savings) => {
					resolve();
					await new Promise<void>((release) => {
						releaseWrite = release;
					});
					await actual.saveSessionSavings(file, savings);
				},
			);
		});

		const first = new HeadroomRuntime({ config: config(), client: client() });
		first.start(context(sessionFile));
		first.restoreSessionSavings({
			tokensSaved: 8_593,
			tokensBefore: 40_000,
			tokensAfter: 31_407,
			bytesSaved: 12_000,
			retrievals: 2,
		});

		const stopPromise = first.stop();
		await writeStarted;
		expect(releaseWrite).toBeDefined();

		releaseWrite?.();
		await stopPromise;

		const resumed = new HeadroomRuntime({ config: config(), client: client() });
		// Use real save implementation for resumed runtime lifecycle.
		vi.mocked(sessionSavings.saveSessionSavings).mockImplementation(
			actual.saveSessionSavings,
		);
		resumed.start(context(sessionFile));
		await vi.waitFor(() => expect(resumed.snapshot().tokensSaved).toBe(8_593));
		expect(resumed.snapshot().retrievals).toBe(2);
		const raw = JSON.parse(
			await readFile(sessionSavings.sessionSavingsPath(sessionFile), "utf8"),
		);
		expect(raw.tokensSaved).toBe(8_593);
		await resumed.stop();
	});
});
