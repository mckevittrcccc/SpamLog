import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { BackHandler } from "react-native";
import { loadSnapshot, type Snapshot } from "./data/repo";

export type Route =
  | { name: "home" }
  | { name: "intake"; callId: string }
  | { name: "call"; id: string }
  | { name: "entity"; id: string }
  | { name: "entities" }
  | { name: "finding"; key: string }
  | { name: "sync" };

type Nav = {
  route: Route;
  push: (r: Route) => void;
  replace: (r: Route) => void;
  back: () => void;
  home: () => void;
};

type Data = {
  snapshot: Snapshot | null;
  error: string | null;
  /** Reload after a write. */
  refresh: () => Promise<void>;
};

const NavCtx = createContext<Nav | null>(null);
const DataCtx = createContext<Data | null>(null);

export function AppProviders(props: { children: ReactNode }) {
  const [stack, setStack] = useState<Route[]>([{ name: "home" }]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setSnapshot(await loadSnapshot());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const back = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (stack.length > 1) {
        back();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [stack.length, back]);

  const nav: Nav = {
    route: stack.at(-1)!,
    push: (r) => setStack((s) => [...s, r]),
    replace: (r) => setStack((s) => [...s.slice(0, -1), r]),
    back,
    home: () => setStack([{ name: "home" }]),
  };

  return (
    <NavCtx.Provider value={nav}>
      <DataCtx.Provider value={{ snapshot, error, refresh }}>{props.children}</DataCtx.Provider>
    </NavCtx.Provider>
  );
}

export function useNav(): Nav {
  const v = useContext(NavCtx);
  if (!v) throw new Error("useNav outside provider");
  return v;
}

export function useData(): Data {
  const v = useContext(DataCtx);
  if (!v) throw new Error("useData outside provider");
  return v;
}
