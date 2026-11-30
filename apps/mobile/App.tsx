import React, { useEffect } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { DefaultTheme, NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BridgeProvider, useBridge } from './src/bridge/BridgeProvider';
import { NodeProvider } from './src/node/NodeProvider';
import { PhoneToolHost } from './src/phoneTools/PhoneToolHost';
import './src/face/liveFace'; // the face follows the node channel from app start, not from first screen
import './src/desk/liveDesk'; // the desk's asks and config follow the node channel from app start too
import { useDeskEnabled } from './src/desk/deskPrefs';
import { lockAppPortrait } from './src/desk/orientationNative';
import { LockGate } from './src/components/LockGate';
import { RootTabNavigator } from './src/navigation/RootNavigator';
import { linking } from './src/navigation/linking';
import { ThemeProvider, usePalette } from './src/theme';
import { useShareIntake } from './src/share/useShareIntake';
import { useQuickIntake } from './src/navigation/useQuickIntake';
import { useWakeWord } from './src/navigation/useWakeWord';
import { MateBrainProvider } from './src/mate/MateBrainProvider';
import type { RootTabParamList } from './src/navigation/types';

/** The tab bar is the root navigator, so the container ref is typed against the tabs. */
const navigationRef = createNavigationContainerRef<RootTabParamList>();

function ThemedNavigationContainer({ children, onReady }: { children: React.ReactNode; onReady?: () => void }) {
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
    <NavigationContainer ref={navigationRef} theme={navTheme} linking={linking} onReady={onReady}>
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

  // MP-N8: the app is portrait (the manifest leaves the orientation free so the desk face can come up sideways on the
  // stand right after a reboot). When the app opens on the desk face, `DeskMode` locks landscape and puts portrait back.
  useEffect(() => {
    if (bridge.ready && desk.ready && !desk.enabled) void lockAppPortrait();
  }, [bridge.ready, desk.ready, desk.enabled]);

  // Wait for the saved desk-mode flag too: with it on, the app opens on the face.
  if (!bridge.ready || !desk.ready) {
    return (
      <View style={[styles.boot, { backgroundColor: palette.bg }]}>
        <ActivityIndicator color={palette.accent} size="large" />
      </View>
    );
  }

  return (
    <ThemedNavigationContainer
      // Desk mode (MP-N5): with the face on, the app opens on it, so a restart or the launcher shows the face.
      onReady={() => {
        if (desk.enabled) navigationRef.navigate('Home', { screen: 'Desk' });
      }}
    >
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
          <MateBrainProvider>
            <NodeProvider>
              <RootContent />
              <PhoneToolHost />
            </NodeProvider>
          </MateBrainProvider>
        </BridgeProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  boot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});