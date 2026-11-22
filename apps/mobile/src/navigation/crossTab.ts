/**
 * Taps that cross the tab bar.
 *
 * Every tab owns its own stack, so `navigate('Chat')` from a screen in another tab bubbles no
 * further than the tab navigator — which has no `Chat` route — and the press is dropped with only a
 * dev warning. The form React Navigation documents for nested navigators is to name the tab and
 * then the screen inside it: `navigate('Sessions', { screen: 'Chat', params })`.
 *
 * `RootStackParamList` keeps typing a screen's `navigation` prop with the flat list of every screen,
 * so the compiler cannot see which names are really out of reach. This helper types the parent tab
 * navigator, which is what makes the nested call checkable.
 */
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import type { NavigationProp, ParamListBase } from '@react-navigation/native';
import type { RootTabParamList } from './types';

export type TabBarNavigation = BottomTabNavigationProp<RootTabParamList>;

/** The tab bar above the current screen's stack (undefined only if the screen is not inside it). */
export function tabBarOf(navigation: NavigationProp<ParamListBase>): TabBarNavigation | undefined {
  return navigation.getParent<TabBarNavigation>();
}
