import React from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { DefaultTheme, NavigationContainer, createNavigationContainerRef, type LinkingOptions } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BridgeProvider, useBridge } from './src/bridge/BridgeProvider';
import { NodeProvider } from './src/node/NodeProvider';
import './src/face/liveFace'; // the face follows the node channel from app start, not from first screen
import './src/desk/liveDesk'; // the desk's asks and config follow the node channel from app start too
import { useDeskEnabled } from './src/desk/deskPrefs';
import { LockGate } from './src/components/LockGate';
import type { RootStackParamList } from './src/navigation/types';
import { ChatScreen } from './src/screens/ChatScreen';
import { CronScreen } from './src/screens/CronScreen';
import { DeskScreen } from './src/screens/DeskScreen';
import { HomeScreen } from './src/screens/HomeScreen';
import { MateScreen } from './src/screens/MateScreen';
import { MemoryScreen } from './src/screens/MemoryScreen';
import { PairScreen } from './src/screens/PairScreen';
import { GitChangesScreen } from './src/screens/GitChangesScreen';
import { ProjectScreen } from './src/screens/ProjectScreen';
import { ProjectsScreen } from './src/screens/ProjectsScreen';
import { RecordConversationScreen } from './src/screens/RecordConversationScreen';
import { SearchScreen } from './src/screens/SearchScreen';
import { SessionsScreen } from './src/screens/SessionsScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { ShareScreen } from './src/screens/ShareScreen';
import { TaskDetailScreen } from './src/screens/TaskDetailScreen';
import { TasksScreen } from './src/screens/TasksScreen';
import { useShareIntake } from './src/share/useShareIntake';
import { useQuickIntake } from './src/navigation/useQuickIntake';
import { useWakeWord } from './src/navigation/useWakeWord';
import { colors } from './src/theme';

const Stack = createNativeStackNavigator<RootStackParamList>();
const navigationRef = createNavigationContainerRef<RootStackParamList>();

/**
 * `hermes-phone://pair?hubUrl=…&code=…`, `hermes-phone://session/<id>`, `hermes-phone://sessions`, `hermes-phone://projects`, `hermes-phone://project/<slug>`, `hermes-phone://memory`.
 */
const linking: LinkingOptions<RootStackParamList> = {
  prefixes: ['hermes-phone://'],
  config: {
    screens: {
      Pair: 'pair',
      Home: 'home',
      Sessions: 'sessions',
      Search: 'search',
      Memory: 'memory',
      Projects: 'projects',
      Project: 'project/:slug',
      GitChanges: 'project/:slug/changes',
      Chat: 'session/:sessionId',
      Settings: 'settings',
      Cron: 'cron',
      Tasks: 'tasks',
      TaskDetail: 'tasks/:board/:taskId',
      Desk: 'desk',
    },
  },
};

const navTheme = {
  ...DefaultTheme,
  colors: {
    ...DefaultTheme.colors,
    background: colors.bg,
    card: colors.surface,
    text: colors.text,
    border: colors.border,
    primary: colors.accent,
  },
};

function Root() {
  const bridge = useBridge();
  const desk = useDeskEnabled();
  // Shares from other apps open the same «Поделиться в Hermes» screen (cold start or warm).
  useShareIntake(navigationRef, bridge.ready);
  // Launcher shortcuts (`hermes-phone://quick/…`) land on Home, which runs them.
  useQuickIntake(navigationRef, bridge.ready);
  // «Привет, Гермес» (off by default): a spoken wake opens the newest chat in «Разговор».
  useWakeWord(navigationRef, { enabled: bridge.wakeWord, mirror: bridge.mirror, ready: bridge.ready });
  if (!bridge.ready || !desk.ready) {
    return (
      <View style={styles.boot}>
        <ActivityIndicator color={colors.accent} size="large" />
      </View>
    );
  }
  return (
    <NavigationContainer ref={navigationRef} theme={navTheme} linking={linking}>
      <StatusBar style="dark" />
      <LockGate>
        <Stack.Navigator
          // Desk mode (MP-N5): with the face on, the app opens on it, so a restart or the launcher shows the face.
          initialRouteName={bridge.pairing.token ? (desk.enabled ? 'Desk' : 'Home') : 'Pair'}
          screenOptions={{
            headerStyle: { backgroundColor: colors.surface },
            headerTintColor: colors.text,
            contentStyle: { backgroundColor: colors.bg },
          }}
        >
          <Stack.Screen name="Pair" component={PairScreen} options={{ headerShown: false }} />
          {/* Home draws its own status header (PC name, Live, hub switcher) — no stack header on top. */}
          <Stack.Screen name="Home" component={HomeScreen} options={{ headerShown: false }} />
          <Stack.Screen name="Sessions" component={SessionsScreen} options={{ title: 'Все чаты' }} />
          <Stack.Screen name="Search" component={SearchScreen} options={{ title: 'Search' }} />
          <Stack.Screen name="Memory" component={MemoryScreen} options={{ title: 'Память' }} />
          <Stack.Screen name="Projects" component={ProjectsScreen} options={{ title: 'Projects' }} />
          <Stack.Screen name="Project" component={ProjectScreen} options={{ title: 'Project' }} />
          <Stack.Screen name="GitChanges" component={GitChangesScreen} options={{ title: 'Изменения' }} />
          <Stack.Screen name="Chat" component={ChatScreen} options={{ title: 'Chat' }} />
          <Stack.Screen name="Share" component={ShareScreen} options={{ title: 'Поделиться' }} />
          <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: 'Settings' }} />
          <Stack.Screen name="Cron" component={CronScreen} options={{ title: 'Automation' }} />
          <Stack.Screen name="Tasks" component={TasksScreen} options={{ title: 'Tasks' }} />
          <Stack.Screen
            name="TaskDetail"
            component={TaskDetailScreen}
            options={({ route }) => ({ title: route.params.title ? `${route.params.title.slice(0, 24)}` : 'Task' })}
          />
          <Stack.Screen name="Mate" component={MateScreen} options={{ headerShown: false, animation: 'fade' }} />
          <Stack.Screen name="Desk" component={DeskScreen} options={{ headerShown: false, animation: 'fade' }} />
          <Stack.Screen name="Record" component={RecordConversationScreen} options={{ title: 'Record conversation' }} />
        </Stack.Navigator>
      </LockGate>
    </NavigationContainer>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <BridgeProvider>
        <NodeProvider>
          <Root />
        </NodeProvider>
      </BridgeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  boot: { flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center' },
});
