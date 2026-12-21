import path from "node:path";
import { Context, Effect } from "effect";
import { type FileSystemError, ValidationError } from "@/core/errors.js";
import { JOURNAL_NAME } from "@/domain/models/state.js";
import { FileSystemPort } from "@/execution/fs/port.js";
import { JournalPort } from "@/execution/journal/port.js";
import { JournalService } from "@/execution/journal/service.js";
import { LockfileWriter, LockfileWriterService } from "@/execution/lockfile/service.js";
import { withProjectLock } from "@/execution/projectLock.js";
import { recoverPending, type RecoveryReporter } from "./recover.js";

export class WriteSession extends Context.Service<
  WriteSession,
  { cwd: string; verify: Effect.Effect<void, FileSystemError> }
>()("WriteSession") {}

export const verifyWriteSession = Effect.fnUntraced(function* (cwd: string) {
  const session = yield* WriteSession;
  if (session.cwd !== cwd)
    return yield* new ValidationError({ message: "The plan belongs to a different project." });
  yield* session.verify;
});

const hasJournal = (cwd: string) =>
  Effect.flatMap(FileSystemPort, (fs) => fs.pathExists(path.join(cwd, JOURNAL_NAME)));
const pendingError = () =>
  new ValidationError({
    message: "Resolve the pending operation before tracking files or applying a reviewed plan.",
  });

export const assertNoPendingOperation = (cwd: string) =>
  Effect.flatMap(hasJournal(cwd), (pending) =>
    pending ? Effect.fail(pendingError()) : Effect.void,
  );

type Policy<B> = { recover: RecoveryReporter } | { pending: Effect.Effect<B, ValidationError> };
export const rejectPending = { pending: Effect.failSync(pendingError) };

// Acquire before loading executable configuration or rebuilding a plan.
// A reviewed operation must never perform implicit recovery first.
export function withWriteSession<A, E, R, B = never>(
  cwd: string,
  policy: Policy<B>,
  operation: Effect.Effect<A, E, R>,
) {
  return withProjectLock(cwd, (verify) =>
    Effect.gen(function* () {
      if ("recover" in policy) yield* recoverPending(cwd, policy.recover, verify);
      else if (yield* hasJournal(cwd)) return yield* policy.pending;
      return yield* operation;
    }).pipe(
      Effect.provideService(WriteSession, { cwd, verify }),
      Effect.provideService(JournalPort, JournalService),
      Effect.provideService(LockfileWriter, LockfileWriterService),
    ),
  );
}
