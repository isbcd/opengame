import { createContext, useContext } from "react";
import type { GameHost } from "./types";

const GameHostContext = createContext<GameHost | null>(null);
export const GameHostProvider = GameHostContext.Provider;

export function useGameHost(): GameHost {
  const host = useContext(GameHostContext);
  if (!host || host.signal.aborted) throw new Error("Game host is not mounted");
  return host;
}
