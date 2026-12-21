import { Schema as S } from "effect";

// Regpick stores SHA-256 digests as lowercase hexadecimal, including base filenames.
const pattern = /^[a-f0-9]{64}$/;
export const sha256 = S.String.check(S.isPattern(pattern));
export const isSha256 = (value: string) => pattern.test(value);
