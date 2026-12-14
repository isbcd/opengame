import type { SessionState } from "@opendesignai/contracts";
import type { ShellSdk } from "@opendesignai/shell-sdk";
import { useEffect, useState } from "react";
import manifest from "../open-design.json" with { type: "json" };

const sessionLabels: Record<SessionState, string> = {
  "signed-in": "Signed in",
  "signed-out": "Signed out",
  "reauth-required": "Sign-in required",
  unavailable: "Session unavailable",
};

export function GameHome({ session }: { session: ShellSdk["session"] }) {
  const [state, setState] = useState<SessionState>();

  useEffect(() => {
    let useInitialAccount = true;
    const unsubscribe = session.on("accountChanged", (account) => {
      useInitialAccount = false;
      setState(account.state);
    });
    void session.getAccount().then((result) => {
      if (useInitialAccount) setState(result.ok ? result.data.state : "unavailable");
    });
    return () => {
      useInitialAccount = false;
      unsubscribe();
    };
  }, [session]);

  return (
    <main>
      <h1>{manifest.title}</h1>
      <p role="status">
        {state === undefined ? "Checking session…" : sessionLabels[state] ?? sessionLabels.unavailable}
      </p>
    </main>
  );
}
