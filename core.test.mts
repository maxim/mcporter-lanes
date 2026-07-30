import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
	buildLaneDirectory,
	buildRunRoot,
	createProcessNonce,
	createRuntimeIdentityRegistry,
	createSecureRootEnsurer,
	formatLaneError,
	getOrCreateRuntimeIdentity,
	injectDaemonDirectory,
	LaneSetupError,
	laneFingerprint,
	quotePosix,
	type SecureRootFileSystem,
	type SecureRootStats,
} from "./core.ts";

const execFileAsync = promisify(execFile);
const PROCESS_NONCE_A = "AAAAAAAAAAA";
const PROCESS_NONCE_B = "BBBBBBBBBBB";

function rootStats({
	uid = 501,
	mode = 0o700,
	directory = true,
	symlink = false,
}: {
	uid?: number;
	mode?: number;
	directory?: boolean;
	symlink?: boolean;
} = {}): SecureRootStats {
	return {
		uid,
		mode,
		isDirectory: () => directory,
		isSymbolicLink: () => symlink,
	};
}

test("the run root is namespaced after the extension", () => {
	assert.equal(buildRunRoot(501), "/tmp/mcporter-lanes-dx");
	assert.equal(buildRunRoot(0xffffffff), "/tmp/mcporter-lanes-1z141z3");
	assert.throws(() => buildRunRoot(-1), LaneSetupError);
});

test("lane fingerprints compact every runtime identity", () => {
	const identity = { processNonce: PROCESS_NONCE_A, runtimeId: "000" };
	const fingerprint = laneFingerprint("session-one", identity);

	assert.match(fingerprint, /^[A-Za-z0-9_-]{16}$/);
	assert.equal(laneFingerprint("session-one", identity), fingerprint);
	assert.equal(new Set([
		fingerprint,
		laneFingerprint("session-two", identity),
		laneFingerprint("session-one", { ...identity, processNonce: PROCESS_NONCE_B }),
		laneFingerprint("session-one", { ...identity, runtimeId: "001" }),
	]).size, 4);
});

test("the longest default lane path remains compact", () => {
	const root = buildRunRoot(0xffffffff);
	const lane = buildLaneDirectory(root, "session", {
		processNonce: PROCESS_NONCE_A,
		runtimeId: "zzz",
	});

	assert.equal(basename(lane).length, 16);
	assert.equal(Buffer.byteLength(lane, "utf8"), 44);
});

test("invalid lane identities fail closed", () => {
	assert.throws(
		() => laneFingerprint("", { processNonce: PROCESS_NONCE_A, runtimeId: "000" }),
		/the Pi session identity is unavailable/,
	);
	assert.throws(
		() => laneFingerprint("session", { processNonce: "unsafe", runtimeId: "000" }),
		/the Pi session runtime identity is invalid/,
	);
	assert.throws(
		() => buildLaneDirectory("", "session", { processNonce: PROCESS_NONCE_A, runtimeId: "000" }),
		/the private run root is unavailable/,
	);
});

test("process nonces require exactly eight random bytes", () => {
	assert.equal(createProcessNonce((size) => new Uint8Array(size)), PROCESS_NONCE_A);
	assert.throws(
		() => createProcessNonce(() => new Uint8Array(7)),
		/the process identity could not be generated/,
	);
});

test("runtime identities are stable per manager and distinct between managers", () => {
	const registry = createRuntimeIdentityRegistry(PROCESS_NONCE_A);
	const firstManager = {};
	const secondManager = {};

	assert.deepEqual(getOrCreateRuntimeIdentity(firstManager, registry), {
		processNonce: PROCESS_NONCE_A,
		runtimeId: "000",
	});
	assert.deepEqual(getOrCreateRuntimeIdentity(firstManager, registry), {
		processNonce: PROCESS_NONCE_A,
		runtimeId: "000",
	});
	assert.deepEqual(getOrCreateRuntimeIdentity(secondManager, registry), {
		processNonce: PROCESS_NONCE_A,
		runtimeId: "001",
	});
});

test("runtime identity capacity fails closed at its fixed-width boundary", () => {
	const registry = createRuntimeIdentityRegistry(PROCESS_NONCE_A);
	registry.nextRuntimeId = 36 ** 3 - 1;

	assert.equal(getOrCreateRuntimeIdentity({}, registry).runtimeId, "zzz");
	assert.throws(
		() => getOrCreateRuntimeIdentity({}, registry),
		/the process runtime identity capacity is exhausted/,
	);
});

test("secure-root validation repairs an owned directory", async () => {
	let mode = 0o755;
	let chmodCalls = 0;
	const fs: SecureRootFileSystem = {
		async mkdir() {
			throw Object.assign(new Error("exists"), { code: "EEXIST" });
		},
		async lstat() {
			return rootStats({ mode });
		},
		async chmod(_root, nextMode) {
			chmodCalls += 1;
			mode = nextMode;
		},
	};
	const ensureRoot = createSecureRootEnsurer({
		platform: "darwin",
		getuid: () => 501,
		fs,
	});

	assert.equal(await ensureRoot(), "/tmp/mcporter-lanes-dx");
	assert.equal(chmodCalls, 1);
	assert.equal(mode, 0o700);
});

test("secure-root validation rejects symlinks and foreign ownership", async () => {
	for (const stats of [
		rootStats({ symlink: true, directory: false }),
		rootStats({ uid: 502 }),
	]) {
		const fs: SecureRootFileSystem = {
			async mkdir() {
				throw Object.assign(new Error("exists"), { code: "EEXIST" });
			},
			async lstat() {
				return stats;
			},
			async chmod() {
				assert.fail("unsafe roots must not be chmodded");
			},
		};
		const ensureRoot = createSecureRootEnsurer({
			platform: "linux",
			getuid: () => 501,
			fs,
		});

		await assert.rejects(ensureRoot());
	}
});

test("a failed secure-root validation can be retried", async () => {
	let attempts = 0;
	const fs: SecureRootFileSystem = {
		async mkdir() {
			attempts += 1;
			if (attempts === 1) throw Object.assign(new Error("denied"), { code: "EACCES" });
		},
		async lstat() {
			return rootStats();
		},
		async chmod() {},
	};
	const ensureRoot = createSecureRootEnsurer({
		platform: "linux",
		getuid: () => 501,
		fs,
	});

	await assert.rejects(ensureRoot(), /the private run root could not be created/);
	assert.equal(await ensureRoot(), "/tmp/mcporter-lanes-dx");
	assert.equal(attempts, 2);
});

test("the real secure root is private on supported platforms", {
	skip: process.platform !== "darwin" && process.platform !== "linux",
}, async () => {
	assert.equal(typeof process.getuid, "function");
	const parent = await mkdtemp(join(tmpdir(), "mcporter-lanes-test-"));
	try {
		const uid = process.getuid();
		const ensureRoot = createSecureRootEnsurer({ runParentDirectory: parent });
		const root = await ensureRoot();
		const stats = await stat(root);

		assert.equal(root, join(parent, `mcporter-lanes-${uid.toString(36)}`));
		assert.equal(stats.uid, uid);
		assert.equal(stats.mode & 0o7777, 0o700);
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
});

test("daemon-directory injection preserves arbitrary POSIX path text", async () => {
	const lane = "/tmp/mcporter lanes/'$value\nnext";
	const command = injectDaemonDirectory(
		`printf '%s' "$MCPORTER_DAEMON_DIR"`,
		lane,
	);
	const { stdout } = await execFileAsync("/bin/sh", ["-c", command], { encoding: "utf8" });

	assert.equal(stdout, lane);
	assert.equal(quotePosix("a'b"), `'a'"'"'b'`);
	assert.throws(() => injectDaemonDirectory(null, lane), /the Bash command is invalid/);
});

test("unexpected errors are not exposed to the model", () => {
	assert.equal(
		formatLaneError(new Error("secret detail")),
		"MCPorter lane unavailable: an unexpected lane setup failure occurred",
	);
	assert.equal(
		formatLaneError(new LaneSetupError("safe detail")),
		"MCPorter lane unavailable: safe detail",
	);
});
