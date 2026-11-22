import React from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { DefaultTheme, NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BridgeProvider, useBridge } from './src/bridge/BridgeProvider';
import { NodeProvider } from './src/node/NodeProvider';
import './src/face/liveFace'; // the face follows the node channel from app start, not from first screen
import './src/desk/liveDesk'; // the desk's asks and config follow the node channel from app start too
import { useDeskEnabled } from './src/desk/deskPrefs';
import { LockGate } from './src/components/LockGate';
import { RootTabNavigator } from './src/navigation/RootNavigator';
import { linking } from './src/navigation/linking';
import { ThemeProvider, usePalette } from './src/theme';
import { useShareIntake } from './src/share/useShareIntake';
import { useQuickIntake } from './src/navigation/useQuickIntake';
import { useWakeWord } from './src/navigation/useWakeWord';
import type { RootTabParamList } from './src/navigation/types';

/** The tab bar is the root navigator, so the container ref is typed against the tabs. */
const navigationRef = createNavigationContainerRef<RootTabParamList>();

function ThemedNavigationContainer({ children }: { children: React.ReactNode }) {
  const palette = usePalette();
  const navTheme = {
    ...DefaultTheme,
    colors: {
      ...DefaultTheme.colors,
      background: palette.bg,
      card: palette.surface,
      text: palette.text,
      border: palette.border,
      primary: palette.accent,
    },
  };
  return (
    <NavigationContainer ref={navigationRef} theme={navTheme} linking={linking}>
      {children}
    </NavigationContainer>
  );
}

function RootContent() {
  const bridge = useBridge();
  const palette = usePalette();
  const desk = useDeskEnabled();
  useShareIntake(navigationRef, bridge.ready);
  useQuickIntake(navigationRef, bridge.ready);
  useWakeWord(navigationRef, { enabled: bridge.wakeWord, mirror: bridge.mirror, ready: bridge.ready });

  // The Home tab picks its first screen (Desk or Home) from `desk.enabled`, so wait for it too.
  if (!bridge.ready || !desk.ready) {
    return (
      <View style={[styles.boot, { backgroundColor: palette.bg }]}>
        <ActivityIndicator color={palette.accent} size="large" />
      </View>
    );
  }

  return (
    <ThemedNavigationContainer>
      <StatusBar style={palette.isDark ? 'light' : 'dark'} />
      <LockGate>
        <RootTabNavigator deskEnabled={desk.enabled} />
      </LockGate>
    </ThemedNavigationContainer>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <BridgeProvider>
          <NodeProvider>
            <RootContent />
          </NodeProvider>
        </BridgeProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  boot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});