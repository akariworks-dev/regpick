import type { PlannedCommands } from "@/domain/models/plan.js";
import { runPackageCommand } from "@/adapters/exec/service.js";
import path from "node:path";
import { Context, Effect } from "effect";
import { type FileSystemError, ValidationError } from "@/core/errors.js";
import { JOURNAL_NAME } from "@/domain/models/state.js";
import { guardedWriter } from "@/adapters/fs/writer.js";
import { ProjectReader, ProjectWriter } from "@/adapters/fs/port.js";
import { JournalPort } from "@/adapters/journal/port.js";
import { JournalService } from "@/adapters/journal/service.js";
import { LockfileWriter, LockfileWriterService } from "@/adapters/lockfile/service.js";
import { withProjectLock } from "@/adapters/projectLock.js";
import { recoverPending, type RecoveryReporter } from "./recover.js";

export class WriteSession extends Context.Service<
  WriteSession,
  {
    cwd: string;
    verify: Effect.Effect<void, FileSystemError>;
    runPackage(command: PlannedCommands[number]): ReturnType<typeof runPackageCommand>;
  }
>()("WriteSession") {}

export const verifyWriteSession = Effect.fnUntraced(function* (cwd: string) {
  const session = yield* WriteSession;
  if (session.cwd !== cwd)
    return yield* new ValidationError({ message: "The plan belongs to a different project." });
  yield* session.verify;
});

const hasJournal = (cwd: string) =>
  Effect.flatMap(ProjectReader, (fs) => fs.pathExists(path.join(cwd, JOURNAL_NAME)));
const pendingError = () =>
  new ValidationError({
    message: "Resolve the pending operation before changing the project.",
  });

// A prompt or project module can outlive the checks at lock acquisition.
// Use this before starting a new write, never inside an open journal.
export const verifyIdleSession = Effect.fnUntraced(function* (cwd: string) {
  yield* verifyWriteSession(cwd);
  if (yield* hasJournal(cwd)) return yield* pendingError();
  return cwd;
});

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
      Effect.provideService(WriteSession, {
        cwd,
        verify,
        runPackage: (command) => runPackageCommand(cwd, command),
      }),
      Effect.provideService(ProjectWriter, guardedWriter(verify)),
      Effect.provideService(JournalPort, JournalService),
      Effect.provideService(LockfileWriter, LockfileWriterService),
    ),
  );
}
