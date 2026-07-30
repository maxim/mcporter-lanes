import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";

const MAX_UNIX_UID = 0xffffffff;
const LANE_FINGERPRINT_BYTES = 12;
const LANE_FINGERPRINT_LENGTH = 16;
const PROCESS_NONCE_BYTES = 8;
const PROCESS_NONCE_LENGTH = 11;
const RUNTIME_ID_WIDTH = 3;
const RUNTIME_ID_RADIX = 36;
const MAX_RUNTIME_IDENTITIES = RUNTIME_ID_RADIX ** RUNTIME_ID_WIDTH;
const PRIVATE_MODE = 0o700;
const PERMISSION_BITS = 0o7777;
const RUN_ROOT_PREFIX = "mcporter-lanes-";
// Extension instances are recreated on /reload, but the SessionManager is not.
// Process-global state preserves its lane and separates concurrent in-process managers.
const RUNTIME_REGISTRY_KEY = Symbol.for("mcporter-lanes.runtime-identities");
const SAFE_LANE_FINGERPRINT = /^[A-Za-z0-9_-]{16}$/;
const SAFE_NONCE = /^[A-Za-z0-9_-]{11}$/;
const SAFE_RUNTIME_ID = /^[0-9a-z]{3}$/;

export class LaneSetupError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LaneSetupError";
	}
}

export interface RuntimeIdentity {
	processNonce: string;
	runtimeId: string;
}

export interface RuntimeIdentityRegistry {
	processNonce: string;
	managerIds: WeakMap<object, string>;
	nextRuntimeId: number;
}

export type RandomBytes = (size: number) => Uint8Array;

export interface SecureRootStats {
	uid: number;
	mode: number;
	isDirectory(): boolean;
	isSymbolicLink(): boolean;
}

export interface SecureRootFileSystem {
	mkdir(root: string, options: { mode: number }): Promise<unknown>;
	lstat(root: string): Promise<SecureRootStats>;
	chmod(root: string, mode: number): Promise<unknown>;
}

export interface SecureRootOptions {
	platform?: string;
	getuid?: (() => number) | null;
	runParentDirectory?: string;
	fs?: SecureRootFileSystem;
}

const defaultSecureRootFileSystem: SecureRootFileSystem = {
	mkdir,
	lstat,
	chmod,
};

function encodedBase64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

function isRuntimeIdentityRegistry(value: unknown): value is RuntimeIdentityRegistry {
	if (typeof value !== "object" || value === null) return false;

	const registry = value as Partial<RuntimeIdentityRegistry>;
	return (
		typeof registry.processNonce === "string" &&
		SAFE_NONCE.test(registry.processNonce) &&
		registry.managerIds instanceof WeakMap &&
		Number.isInteger(registry.nextRuntimeId) &&
		(registry.nextRuntimeId ?? -1) >= 0 &&
		(registry.nextRuntimeId ?? MAX_RUNTIME_IDENTITIES + 1) <= MAX_RUNTIME_IDENTITIES
	);
}

function isErrorCode(error: unknown, code: string): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === code
	);
}

function requireValidUid(uid: unknown): asserts uid is number {
	if (!Number.isInteger(uid) || (uid as number) < 0 || (uid as number) > MAX_UNIX_UID) {
		throw new LaneSetupError("the Unix user identity is invalid");
	}
}

function requireValidRootStats(stats: SecureRootStats, uid: number): void {
	if (stats.isSymbolicLink()) {
		throw new LaneSetupError("the private run root must not be a symbolic link");
	}
	if (!stats.isDirectory()) {
		throw new LaneSetupError("the private run root is not a directory");
	}
	if (stats.uid !== uid) {
		throw new LaneSetupError("the private run root ownership could not be verified");
	}
}

async function readRootStats(
	root: string,
	uid: number,
	fs: SecureRootFileSystem,
): Promise<SecureRootStats> {
	let stats: SecureRootStats;
	try {
		stats = await fs.lstat(root);
	} catch {
		throw new LaneSetupError("the private run root metadata could not be read");
	}
	requireValidRootStats(stats, uid);
	return stats;
}

async function validateSecureRoot(
	root: string,
	uid: number,
	fs: SecureRootFileSystem,
): Promise<string> {
	try {
		await fs.mkdir(root, { mode: PRIVATE_MODE });
	} catch (error) {
		if (!isErrorCode(error, "EEXIST")) {
			throw new LaneSetupError("the private run root could not be created");
		}
	}

	let stats = await readRootStats(root, uid, fs);
	if ((stats.mode & PERMISSION_BITS) !== PRIVATE_MODE) {
		try {
			await fs.chmod(root, PRIVATE_MODE);
		} catch {
			throw new LaneSetupError("the private run root permissions could not be secured");
		}

		stats = await readRootStats(root, uid, fs);
		if ((stats.mode & PERMISSION_BITS) !== PRIVATE_MODE) {
			throw new LaneSetupError("the private run root permissions could not be verified");
		}
	}

	return root;
}

export function laneFingerprint(
	sessionId: unknown,
	identity: RuntimeIdentity,
): string {
	if (typeof sessionId !== "string" || sessionId.length === 0) {
		throw new LaneSetupError("the Pi session identity is unavailable");
	}
	if (!SAFE_NONCE.test(identity.processNonce) || !SAFE_RUNTIME_ID.test(identity.runtimeId)) {
		throw new LaneSetupError("the Pi session runtime identity is invalid");
	}

	// Hash every identity into one compact component. Besides hiding opaque IDs,
	// this leaves ample Unix-socket path space without depending on MCPorter internals.
	const digest = createHash("sha256")
		.update("mcporter-lanes\0", "utf8")
		.update(sessionId, "utf8")
		.update("\0", "utf8")
		.update(identity.processNonce, "ascii")
		.update(identity.runtimeId, "ascii")
		.digest();
	const fingerprint = encodedBase64Url(digest.subarray(0, LANE_FINGERPRINT_BYTES));
	if (fingerprint.length !== LANE_FINGERPRINT_LENGTH || !SAFE_LANE_FINGERPRINT.test(fingerprint)) {
		throw new LaneSetupError("the MCPorter lane identity is invalid");
	}
	return fingerprint;
}

export function createProcessNonce(random: RandomBytes = randomBytes): string {
	const bytes = random(PROCESS_NONCE_BYTES);
	if (bytes.byteLength !== PROCESS_NONCE_BYTES) {
		throw new LaneSetupError("the process identity could not be generated");
	}

	const nonce = encodedBase64Url(bytes);
	if (nonce.length !== PROCESS_NONCE_LENGTH || !SAFE_NONCE.test(nonce)) {
		throw new LaneSetupError("the process identity is invalid");
	}
	return nonce;
}

export function createRuntimeIdentityRegistry(
	processNonce = createProcessNonce(),
): RuntimeIdentityRegistry {
	if (!SAFE_NONCE.test(processNonce)) {
		throw new LaneSetupError("the process identity is invalid");
	}
	return {
		processNonce,
		managerIds: new WeakMap<object, string>(),
		nextRuntimeId: 0,
	};
}

export function getRuntimeIdentityRegistry(
	random: RandomBytes = randomBytes,
): RuntimeIdentityRegistry {
	const host = globalThis as unknown as Record<PropertyKey, unknown>;
	const current = host[RUNTIME_REGISTRY_KEY];
	if (current === undefined) {
		const registry = createRuntimeIdentityRegistry(createProcessNonce(random));
		host[RUNTIME_REGISTRY_KEY] = registry;
		return registry;
	}
	if (!isRuntimeIdentityRegistry(current)) {
		throw new LaneSetupError("the process runtime identity registry is invalid");
	}
	return current;
}

export function getOrCreateRuntimeIdentity(
	sessionManager: object,
	registry = getRuntimeIdentityRegistry(),
): RuntimeIdentity {
	if ((typeof sessionManager !== "object" && typeof sessionManager !== "function") || sessionManager === null) {
		throw new LaneSetupError("the Pi session runtime identity is unavailable");
	}
	if (!isRuntimeIdentityRegistry(registry)) {
		throw new LaneSetupError("the process runtime identity registry is invalid");
	}

	// Exact object identity separates concurrent runtimes that reuse one persisted
	// session ID, while the non-reused counter keeps one manager stable on /reload.
	let runtimeId = registry.managerIds.get(sessionManager);
	if (runtimeId === undefined) {
		if (registry.nextRuntimeId >= MAX_RUNTIME_IDENTITIES) {
			throw new LaneSetupError("the process runtime identity capacity is exhausted");
		}
		runtimeId = registry.nextRuntimeId.toString(RUNTIME_ID_RADIX).padStart(RUNTIME_ID_WIDTH, "0");
		registry.nextRuntimeId += 1;
		registry.managerIds.set(sessionManager, runtimeId);
	}

	return { processNonce: registry.processNonce, runtimeId };
}

export function buildRunRoot(uid: unknown, runParentDirectory = "/tmp"): string {
	requireValidUid(uid);
	return join(runParentDirectory, `${RUN_ROOT_PREFIX}${uid.toString(36)}`);
}

export function createSecureRootEnsurer(
	options: SecureRootOptions = {},
): () => Promise<string> {
	let successfulValidation: Promise<string> | undefined;

	return () => {
		if (successfulValidation !== undefined) return successfulValidation;

		const validation = (async () => {
			const platform = options.platform ?? process.platform;
			// Windows uses named pipes that ignore MCPORTER_DAEMON_DIR, and the
			// injected POSIX export is valid only for local macOS/Linux Bash.
			if (platform !== "darwin" && platform !== "linux") {
				throw new LaneSetupError("the local platform is not supported");
			}

			const getuid = "getuid" in options
				? options.getuid
				: typeof process.getuid === "function"
					? process.getuid
					: undefined;
			if (typeof getuid !== "function") {
				throw new LaneSetupError("the Unix user identity is unavailable");
			}

			const uid = getuid();
			requireValidUid(uid);
			const root = buildRunRoot(uid, options.runParentDirectory ?? "/tmp");
			return validateSecureRoot(root, uid, options.fs ?? defaultSecureRootFileSystem);
		})();

		successfulValidation = validation;
		void validation.catch(() => {
			// A rejected promise must not permanently block calls after the root is repaired.
			if (successfulValidation === validation) successfulValidation = undefined;
		});
		return validation;
	};
}

export const ensureSecureRoot = createSecureRootEnsurer();

export function buildLaneDirectory(
	root: string,
	sessionId: unknown,
	identity: RuntimeIdentity,
): string {
	if (typeof root !== "string" || root.length === 0) {
		throw new LaneSetupError("the private run root is unavailable");
	}

	return join(root, laneFingerprint(sessionId, identity));
}

export function quotePosix(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function injectDaemonDirectory(command: unknown, laneDirectory: string): string {
	// Parent and subagents share process.env, so keep the value inside this one
	// Bash execution rather than creating a process-global concurrency race.
	if (typeof command !== "string") {
		throw new LaneSetupError("the Bash command is invalid");
	}
	return `export MCPORTER_DAEMON_DIR=${quotePosix(laneDirectory)}\n${command}`;
}

export function formatLaneError(error: unknown): string {
	const detail = error instanceof LaneSetupError
		? error.message
		: "an unexpected lane setup failure occurred";
	return `MCPorter lane unavailable: ${detail}`;
}
