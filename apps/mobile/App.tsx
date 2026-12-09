import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AppProviders, useNav } from "./src/nav";
import { CallScreen } from "./src/screens/CallScreen";
import { EntitiesScreen, EntityScreen } from "./src/screens/EntityScreens";
import { FindingScreen } from "./src/screens/FindingScreen";
import { HomeScreen } from "./src/screens/HomeScreen";
import { IntakeScreen } from "./src/screens/IntakeScreen";
import { SyncScreen } from "./src/screens/SyncScreen";

function Router() {
  const { route } = useNav();
  switch (route.name) {
    case "home":
      return <HomeScreen />;
    case "intake":
      return <IntakeScreen key={route.callId} callId={route.callId} />;
    case "call":
      return <CallScreen key={route.id} id={route.id} />;
    case "entities":
      return <EntitiesScreen />;
    case "entity":
      return <EntityScreen key={route.id} id={route.id} />;
    case "finding":
      return <FindingScreen key={route.key} findingKey={route.key} />;
    case "sync":
      return <SyncScreen />;
  }
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppProviders>
        <StatusBar style="auto" />
        <Router />
      </AppProviders>
    </SafeAreaProvider>
  );
}
