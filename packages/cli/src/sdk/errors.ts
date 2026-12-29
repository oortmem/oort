import {
  DECIDE_VENDORS,
  MissingCredentialError,
  decideVendorByEnv,
  type DecideVendor,
} from '@oortmem/core';
import type { DecideErrorKind } from '@oortmem/decide-jev';
import { OortCloudError } from '../cloud.js';
import { describeError, isDrexError } from '../describe-error.js';
import { ROLE_VENDOR, UnusedNaceKeyError } from '../credentials.js';
import { PROVIDER_ENV } from '../keychain.js';
import { OortRelayError } from '../relay.js';
import { Refusal } from '../util.js';

/**
 * The SDK's errors (CON-108 §5): the ten `oort.v1` codes as classes, each with a stable `reason`.
 * Built on the CLI's `describeError` (one table for both), without its CLI-only fixes (`--yes`,
 * `oort --help`). Messages name fields, never their values, and never carry a key.
 */

export type OortErrorCode =
  | 'usage'
  | 'not-found'
  | 'ambiguous-id'
  | 'needs-key'
  | 'needs-login'
  | 'needs-confirmation'
  | 'cloud-only'
  | 'network'
  | 'refused'
  | 'internal';

export interface OortErrorOptions {
  fix?: string | null;
  reason?: string;
  status?: number;
  retryable?: boolean;
  retryAfter?: number;
}

export class OortError extends Error {
  readonly code: OortErrorCode;
  /** A runnable `oort …` command where one fixes it, else null. */
  readonly fix: string | null;
  /** A finer, stable string (`principal-required`, `daily-limit`, …). */
  readonly reason?: string;
  /** The HTTP status (cloud). */
  readonly status?: number;
  readonly retryable: boolean;
  /** Seconds the service asked to wait before a retry (`Retry-After`), when it said. */
  readonly retryAfter?: number;

  constructor(code: OortErrorCode, message: string, opts: OortErrorOptions = {}) {
    super(message);
    this.name = 'OortError';
    this.code = code;
    this.fix = opts.fix ?? null;
    if (opts.reason !== undefined) this.reason = opts.reason;
    if (opts.status !== undefined && opts.status > 0) this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    if (opts.retryAfter !== undefined) this.retryAfter = opts.retryAfter;
  }
}

export class OortUsageError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('usage', message, opts);
    this.name = 'OortUsageError';
  }
}
export class OortNotFoundError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('not-found', message, opts);
    this.name = 'OortNotFoundError';
  }
}
export class OortAmbiguousIdError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('ambiguous-id', message, opts);
    this.name = 'OortAmbiguousIdError';
  }
}
export type ModelRole = 'embed' | 'rerank' | 'decide' | 'write';
export class OortNeedsKeyError extends OortError {
  readonly role: ModelRole;
  /** The environment variable that would supply the key. */
  readonly envVar: string;
  constructor(message: string, role: ModelRole, envVar: string, opts: OortErrorOptions = {}) {
    super('needs-key', message, { reason: 'missing-key', ...opts });
    this.name = 'OortNeedsKeyError';
    this.role = role;
    this.envVar = envVar;
  }
}
export class OortNeedsLoginError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('needs-login', message, { fix: 'oort login', ...opts });
    this.name = 'OortNeedsLoginError';
  }
}
export class OortNeedsConfirmationError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('needs-confirmation', message, opts);
    this.name = 'OortNeedsConfirmationError';
  }
}
export class OortCloudOnlyError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('cloud-only', message, opts);
    this.name = 'OortCloudOnlyError';
  }
}
export class OortNetworkError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('network', message, { retryable: true, ...opts });
    this.name = 'OortNetworkError';
  }
}
export class OortRefusedError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('refused', message, opts);
    this.name = 'OortRefusedError';
  }
}
export class OortInternalError extends OortError {
  constructor(message: string, opts: OortErrorOptions = {}) {
    super('internal', message, opts);
    this.name = 'OortInternalError';
  }
}

/** The key variable for a role; `decider` is who decides (`decideVendorOf`). */
const roleEnv = (role: ModelRole, decider: DecideVendor = DECIDE_VENDORS.jev): string =>
  role === 'decide' ? decider.envVar : PROVIDER_ENV[ROLE_VENDOR[role]];

/** The role a `MissingCredentialError` is for, from its config key (`writer.apiKey` is `write`). */
function roleOf(configKey: string): ModelRole {
  const section = configKey.split('.')[0];
  if (section === 'writer') return 'write';
  return section === 'embed' || section === 'rerank' || section === 'decide' ? section : 'embed';
}

/** The fix a role's missing key takes: free local models for embed and rerank, else a vendor key. */
export function keyFix(role: ModelRole, decider: DecideVendor = DECIDE_VENDORS.jev): string {
  if (role === 'embed' || role === 'rerank') return 'oort models pull';
  return `oort keys set ${role === 'decide' ? decider.key : ROLE_VENDOR[role]}`;
}

export function needsKey(role: ModelRole, what: string, decider?: DecideVendor): OortNeedsKeyError {
  return new OortNeedsKeyError(
    `${what} needs the ${role} model, and no key or local model serves it.`,
    role,
    roleEnv(role, decider),
    { fix: keyFix(role, decider) },
  );
}

/** A fix the CLI offers that an SDK caller cannot run: "the same again with --yes", `oort --help`. */
function sdkFix(fix: string | null): string | null {
  if (fix === null || fix === '' || fix.includes('--yes') || fix.startsWith('oort --help'))
    return null;
  return fix;
}

/** The reasons Oort Cloud's failures have, for the same ones from Nace.AI. */
const DREX_REASON: Partial<Record<DecideErrorKind, string>> = {
  auth: 'key-rejected',
  'no-credit': 'payment-required',
  'rate-limit': 'rate-limit',
  server: 'busy',
  network: 'unreachable',
  timeout: 'timeout',
};

/** A safe class name for a message: letters and digits only. */
const safeName = (e: Error): string => e.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 64) || 'Error';

/**
 * Oort Cloud's end-user refusals (CON-132), with the reasons the SDK's own checks use for the
 * same mistakes: a server key without `Oort-User` is `user-missing`, as a dropped id is here.
 */
function endUserRefusal(
  e: OortCloudError,
  opts: { fix: string | null; status: number; retryAfter?: number },
): OortError | undefined {
  switch (e.apiCode) {
    case 'user_missing':
      return new OortUsageError(e.message, { ...opts, reason: 'user-missing' });
    case 'self_not_derivable':
      return new OortUsageError(e.message, { ...opts, reason: 'self-not-derivable' });
    case 'bad_user':
      return new OortUsageError(e.message, { ...opts, reason: 'bad-user' });
    case 'user_not_supported':
      return new OortUsageError(e.message, { ...opts, reason: 'user-not-supported' });
    case 'star_with_user':
      return new OortRefusedError(e.message, { ...opts, reason: 'star-with-user' });
    case 'end_user_erased':
      // Erased while the write ran: nothing was stored, and a retry would make a new end user.
      return e.status === 409
        ? new OortRefusedError(e.message, { ...opts, reason: 'end-user-erased', retryable: false })
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Oort Cloud's judgment refusals, with the reasons local mode gives the same refusals: the wire
 * codes are snake_case, the reasons kebab-case.
 */
const JUDGMENT_REASONS: Readonly<Record<string, string>> = {
  experts_not_listed: 'experts-not-listed',
  not_an_expert: 'not-an-expert',
  daily_limit: 'daily-limit',
  expert_only: 'expert-only',
};

function judgmentRefusal(
  e: OortCloudError,
  opts: { fix: string | null; status: number; retryAfter?: number },
): OortError | undefined {
  // The daily count could not be kept, so nothing was saved: the same call may be run again.
  if (e.apiCode === 'cap_unavailable')
    return new OortRefusedError(e.message, { ...opts, reason: 'cap-unavailable', retryable: true });
  const reason = e.apiCode === undefined ? undefined : JUDGMENT_REASONS[e.apiCode];
  return reason === undefined ? undefined : new OortRefusedError(e.message, { ...opts, reason });
}

/** Oort Cloud's refusal as its SDK class, with the reason its kind and the API's code give. */
function fromCloud(e: OortCloudError): OortError {
  const info = describeError(e, () => '');
  const opts = {
    fix: sdkFix(info.fix),
    status: e.status,
    ...(e.retryAfterSec !== undefined && { retryAfter: e.retryAfterSec }),
  };
  switch (e.kind) {
    case 'unauthorized':
      return new OortNeedsLoginError(e.message, {
        ...opts,
        fix: 'oort login',
        reason: 'key-rejected',
      });
    case 'rate-limit':
      // A limit that passes with time: retry later (after `retryAfter` when the API says).
      return new OortRefusedError(e.message, { ...opts, reason: e.kind, retryable: true });
    case 'payment-required':
    case 'not-enabled':
    case 'hive-not-enabled':
      return new OortRefusedError(e.message, { ...opts, reason: e.kind });
    case 'refused': {
      // CON-132: only a server key acts for end users.
      if (e.apiCode === 'end_users_not_allowed')
        return new OortRefusedError(e.message, { ...opts, reason: 'end-users-not-allowed' });
      const judged = judgmentRefusal(e, opts);
      if (judged !== undefined) return judged;
      return new OortRefusedError(e.message, { ...opts, reason: 'forbidden' });
    }
    case 'end-user-limit':
      // The plan's end users are all taken: a new one waits for an erasure, not for time.
      return new OortRefusedError(e.message, { ...opts, reason: e.kind });
    case 'end-users-unsupported':
      return new OortRefusedError(e.message, { ...opts, reason: e.kind });
    case 'too-large':
      return new OortUsageError(e.message, { ...opts, reason: 'too-large' });
    case 'bad-place':
      // As local mode refuses a place or a filter core's rules refuse; the message is Oort
      // Cloud's own (core's, or the near limit's), unchanged.
      return new OortUsageError(e.message, { ...opts, reason: 'invalid-argument' });
    case 'not-found':
      return new OortNotFoundError(e.message, opts);
    case 'ambiguous-prefix':
      return new OortAmbiguousIdError(e.message, opts);
    case 'busy':
      return new OortNetworkError(e.message, { ...opts, reason: 'busy' });
    case 'network':
      return new OortNetworkError(e.message, {
        ...opts,
        reason: e.apiCode === 'timeout' ? 'timeout' : 'unreachable',
      });
    case 'bad-request':
      // Defined here: the CLI reads every 409 but `ambiguous` as a bad request.
      if (e.status === 409 && e.apiCode === 'preview_required')
        return new OortNeedsConfirmationError(e.message, { ...opts, reason: 'preview-required' });
      if (e.status === 409 && e.apiCode === 'findings_unacknowledged')
        return new OortNeedsConfirmationError(e.message, {
          ...opts,
          reason: 'findings-unacknowledged',
        });
      if (e.apiCode === 'scope_denied')
        return new OortRefusedError(e.message, { ...opts, reason: 'scope-denied' });
      if (e.status === 409 && e.apiCode === 'not_current')
        return new OortRefusedError(e.message, { ...opts, reason: 'not-current' });
      return (
        endUserRefusal(e, opts) ?? new OortUsageError(e.message, { ...opts, reason: 'bad-request' })
      );
  }
}

/**
 * Any error as an `OortError`. An `OortError` passes through. Engine refusals and Drex's failures
 * keep their message (ours, with no input values); other vendor and unknown errors keep their class
 * name only, never a message or cause that could echo an option or a key.
 */
export function toOortError(e: unknown): OortError {
  if (e instanceof OortError) return e;
  if (e instanceof OortCloudError) return fromCloud(e);
  const err = e instanceof Error ? e : new Error('non-error thrown');
  if (err instanceof MissingCredentialError) {
    const role = roleOf(err.configKey);
    const fix =
      err instanceof UnusedNaceKeyError
        ? 'oort setup'
        : keyFix(role, decideVendorByEnv(err.envVar));
    return new OortNeedsKeyError(err.message, role, err.envVar, { fix });
  }
  if (err.name === 'StoreMigrationRequiredError') {
    return new OortRefusedError(
      'The store needs a migration and migrate is false; run `oort doctor`, or create the handle with migrate: true.',
      { fix: 'oort doctor', reason: 'migration-required' },
    );
  }
  if (err.name === 'StoreNewerError') {
    return new OortRefusedError(
      'A newer Oort upgraded the store, and this version of oortmem cannot read it. The memories are safe; update oortmem to at least that version.',
      { fix: 'oort update', reason: 'store-newer' },
    );
  }
  if ((err as { code?: unknown }).code === 'SQLITE_BUSY') {
    return new OortInternalError('The local store stayed locked by another process; try again.', {
      reason: 'store-busy',
      retryable: true,
    });
  }
  if (err.name === 'EmbedderMismatchError') {
    return new OortUsageError(err.message, { fix: 'oort reembed', reason: 'embedder-mismatch' });
  }
  if (err.name === 'SpatialUnsupportedError') {
    return new OortRefusedError(err.message, { reason: 'spatial-unsupported' });
  }
  if (err.name === 'GrantError' || err.name === 'ScopeDeniedError') {
    return new OortRefusedError(err.message, { reason: 'scope-denied' });
  }
  if (err.name === 'PredictionError') {
    const kind = (err as Error & { kind?: string }).kind;
    if (kind === 'not-found') return new OortNotFoundError(err.message, { reason: 'not-found' });
    if (kind === 'ambiguous') return new OortAmbiguousIdError(err.message);
    return new OortRefusedError(err.message, {
      reason: kind === 'unsupported' ? 'predictions-unsupported' : (kind ?? 'refused'),
      ...(kind === 'conflict' && { retryable: true }),
    });
  }
  if (err.name === 'PredictionPurgeError') {
    // The same call again finishes the purge.
    return new OortInternalError(err.message, {
      reason: 'predictions-not-purged',
      retryable: true,
    });
  }
  if (err.name === 'FeedbackError') {
    const kind = (err as Error & { kind?: string }).kind;
    if (kind === 'invalid') return new OortUsageError(err.message, { reason: 'invalid-argument' });
    if (kind === 'not-found' || kind === 'memory-not-found') {
      return new OortNotFoundError(err.message, { reason: kind });
    }
    if (kind === 'ambiguous') return new OortAmbiguousIdError(err.message);
    // A conflict changed nothing and may be run again; an in-progress resolve is finished by
    // running the same call again. A supersede whose new memory could not be taken back left the
    // memories changed: `memory-changed`, not retryable, so the caller looks before acting.
    if ((err as Error & { memoryChanged?: boolean }).memoryChanged === true) {
      return new OortRefusedError(err.message, { reason: 'memory-changed', retryable: false });
    }
    return new OortRefusedError(err.message, {
      reason: kind === 'unsupported' ? 'feedback-unsupported' : (kind ?? 'refused'),
      ...((kind === 'conflict' || kind === 'in-progress') && { retryable: true }),
    });
  }
  if (err.name === 'FeedbackPurgeError') {
    // The memory is still there (a judgment is withdrawn by then); the same forget removes its
    // feedback again.
    return new OortInternalError(err.message, { reason: 'feedback-not-purged', retryable: true });
  }
  if (err.name === 'JudgmentInputError' || err.name === 'ExportFormatError') {
    return new OortUsageError(err.message, { reason: 'invalid-argument' });
  }
  const own = err instanceof Refusal || err instanceof OortRelayError;
  const info = describeError(err, () => '');
  const fix = sdkFix(info.fix);
  if (err instanceof OortRelayError) {
    if (err.kind === 'unauthorized')
      return new OortNeedsLoginError(err.message, { reason: 'key-rejected', status: err.status });
    const after = err.retryAfterSec === undefined ? {} : { retryAfter: err.retryAfterSec };
    if (err.kind === 'busy')
      return new OortNetworkError(err.message, {
        reason: 'busy',
        status: err.status,
        fix,
        ...after,
      });
    return new OortRefusedError(err.message, {
      reason: err.kind,
      status: err.status,
      fix,
      ...after,
      ...(err.kind === 'rate-limit' && { retryable: true }),
    });
  }
  if (isDrexError(err)) {
    const { drex } = DECIDE_VENDORS;
    const opts: OortErrorOptions = {
      fix,
      ...(DREX_REASON[err.kind] !== undefined && { reason: DREX_REASON[err.kind] }),
      ...(err.status !== undefined && { status: err.status }),
      ...(info.retryable === true && { retryable: true }),
    };
    if (info.code === 'needs-key')
      return new OortNeedsKeyError(err.message, 'decide', drex.envVar, opts);
    if (info.code === 'refused') return new OortRefusedError(err.message, opts);
    if (info.code === 'network') return new OortNetworkError(err.message, opts);
  }
  if (own) {
    const reason = err.message.startsWith('scope_denied') ? 'scope-denied' : undefined;
    const opts = { fix, ...(reason !== undefined && { reason }) };
    switch (info.code) {
      case 'usage':
        return new OortUsageError(err.message, opts);
      case 'not-found':
        return new OortNotFoundError(err.message, opts);
      case 'ambiguous-id':
        return new OortAmbiguousIdError(err.message, opts);
      case 'needs-login':
        return new OortNeedsLoginError(err.message, { ...opts, reason: 'no-key' });
      case 'needs-confirmation':
        return new OortNeedsConfirmationError(err.message, opts);
      case 'cloud-only':
        return new OortCloudOnlyError(err.message, opts);
      case 'network':
        return new OortNetworkError(err.message, opts);
      case 'refused':
        return new OortRefusedError(err.message, opts);
      case 'needs-key':
        return new OortNeedsKeyError(err.message, 'write', roleEnv('write'), opts);
      case 'internal':
        return new OortInternalError(err.message, opts);
    }
  }
  if (info.code === 'network') {
    return new OortNetworkError(`Could not reach a model or Oort service (${safeName(err)}).`, {
      reason: 'unreachable',
    });
  }
  return new OortInternalError(`An internal error stopped this call (${safeName(err)}).`);
}
