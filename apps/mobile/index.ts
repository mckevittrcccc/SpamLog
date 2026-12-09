import { getRandomValues } from "expo-crypto";
import { registerRootComponent } from "expo";

// uuid (used for client-generated IDs) needs crypto.getRandomValues.
const g = globalThis as { crypto?: { getRandomValues?: unknown } };
if (typeof g.crypto?.getRandomValues !== "function") {
  g.crypto = { ...(g.crypto ?? {}), getRandomValues };
}

const App = require("./App").default;
registerRootComponent(App);
