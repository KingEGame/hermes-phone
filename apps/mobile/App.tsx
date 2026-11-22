import React from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { DefaultTheme, NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BridgeProvider, useBridge } from './src/bridge/BridgeProvider';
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
  useShareIntake(navigationRef, bridge.ready);
  useQuickIntake(navigationRef, bridge.ready);
  useWakeWord(navigationRef, { enabled: bridge.wakeWord, mirror: bridge.mirror, ready: bridge.ready });

  if (!bridge.ready) {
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
        <RootTabNavigator />
      </LockGate>
    </ThemedNavigationContainer>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <BridgeProvider>
          <RootContent />
        </BridgeProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  boot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});