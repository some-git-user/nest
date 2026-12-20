import fs from 'fs';

export type InsecureFileReason = 'owner-mismatch' | 'group-or-other-writable';

/**
 * A file was rejected because of who owns it or who may write to it.
 *
 * Carries the reason so a caller can tell these apart from every other config
 * failure. It matters because the remedy differs: an ownership or mode problem
 * on the root-owned packaged config is fixed by running as root, while a
 * rejected path or an unreadable user-owned file is not, and telling an operator
 * to reach for sudo in that case sends them down a dead end.
 *
 * Lives here rather than in the config module because it must be importable
 * without evaluating the config, which is what the CLI entry point needs.
 */
export class InsecureFileError extends Error {
	readonly reason: InsecureFileReason;

	constructor(message: string, reason: InsecureFileReason) {
		super(message);
		this.name = 'InsecureFileError';
		this.reason = reason;
	}
}

const INSECURE_FILE_REASONS: readonly string[] = [
	'owner-mismatch',
	'group-or-other-writable',
];

/**
 * True for an InsecureFileError.
 *
 * Matches on shape rather than with instanceof: the CLI entry point loads this
 * module while isolating module registries, where the same class can exist twice
 * and instanceof would report false for a genuine instance.
 */
export const isInsecureFileError = (
	error: unknown,
): error is InsecureFileError =>
	error instanceof Error &&
	INSECURE_FILE_REASONS.includes(String((error as {reason?: unknown}).reason));

export type FileSecurityValidationResult =
	| {ok: true}
	| {
			ok: false;
			reason: InsecureFileReason;
			expectedUid: number;
			actualUid: number;
	  };

export const validateUnixFileSecurity = (
	fileStat: fs.Stats,
	expectedUid: number,
): FileSecurityValidationResult => {
	if (fileStat.uid !== expectedUid) {
		return {
			ok: false,
			reason: 'owner-mismatch',
			expectedUid,
			actualUid: fileStat.uid,
		};
	}

	const isGroupWritable = (fileStat.mode & 0o020) !== 0;
	const isOtherWritable = (fileStat.mode & 0o002) !== 0;
	if (isGroupWritable || isOtherWritable) {
		return {
			ok: false,
			reason: 'group-or-other-writable',
			expectedUid,
			actualUid: fileStat.uid,
		};
	}

	return {ok: true};
};
