import { observe } from "./core.js";

type Session = Record<
  | "contended"
  | "idle"
  | "pending"
  | "unchanged"
  | "revised"
  | "fresh"
  | "stale"
  | "markerLost"
  | "missing"
  | "vacant"
  | "replaced"
  | "peerEntered"
  | "peerWrote"
  | "staleAfterPeer",
  boolean
>;
export const session = await observe<Session>("session");
