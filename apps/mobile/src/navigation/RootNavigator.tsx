import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { getFocusedRouteNameFromRoute } from '@react-navigation/native';
import type { RootStackParamList, RootTabParamList } from './types';
import { HomeScreen } from '../screens/HomeScreen';
import { SessionsScreen } from '../screens/SessionsScreen';
import { SearchScreen } from '../screens/SearchScreen';
import { MemoryScreen } from '../screens/MemoryScreen';
import { ProjectsScreen } from '../screens/ProjectsScreen';
import { ProjectScreen } from '../screens/ProjectScreen';
import { GitChangesScreen } from '../screens/GitChangesScreen';
import { ChatScreen } from '../screens/ChatScreen';
import { ShareScreen } from '../screens/ShareScreen';
import { SettingsScreen } from '../screens/SettingsScreen';
import { CommandsReferenceScreen } from '../screens/CommandsReferenceScreen';
import { CronScreen } from '../screens/CronScreen';
import { TasksScreen } from '../screens/TasksScreen';
import { TaskDetailScreen } from '../screens/TaskDetailScreen';
import { MateScreen } from '../screens/MateScreen';
import { DeskScreen } from '../screens/DeskScreen';
import { RecordConversationScreen } from '../screens/RecordConversationScreen';
import { PairScreen } from '../screens/PairScreen';
import { Home, MessageSquare, Kanban, Clock, Settings } from 'lucide-react-native';
import { usePalette } from '../theme';

const Stack = createNativeStackNavigator<RootStackParamList>();

/** The tab bar's own param list lives in `./types` (deep links are typed against it). */
export type { RootTabParamList } from './types';

const Tab = createBottomTabNavigator<RootTabParamList>();

/** Таб-бар: 5 основных табов, каждый со своим стеком */
export function RootTabNavigator({ deskEnabled = false }: { deskEnabled?: boolean }) {
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        headerShown: false,
      })}
    >
      {/* Главная — дашборд */}
      <Tab.Screen
        name="Home"
        // Desk mode (MP-N5): with the face on, the Home tab opens on Desk, so a restart or the launcher shows the face.
        children={() => <HomeStack initial={deskEnabled ? 'Desk' : 'Home'} />}
        options={({ route }) => ({
          // The desk face is full screen: no tab bar while it is shown.
          tabBarStyle: (getFocusedRouteNameFromRoute(route) ?? (deskEnabled ? 'Desk' : 'Home')) === 'Desk' ? { display: 'none' } : undefined,
          tabBarLabel: 'Главная',
          tabBarIcon: ({ focused, color }) => (
            <TabIcon name="Home" focused={focused} color={color} />
          ),
        })}
      />
      {/* Чаты — список всех сессий */}
      <Tab.Screen
        name="Sessions"
        component={SessionsStack}
        options={{
          tabBarLabel: 'Чаты',
          tabBarIcon: ({ focused, color }) => (
            <TabIcon name="MessageSquare" focused={focused} color={color} />
          ),
        }}
      />
      {/* Задачи — канбан */}
      <Tab.Screen
        name="Tasks"
        component={TasksStack}
        options={{
          tabBarLabel: 'Задачи',
          tabBarIcon: ({ focused, color }) => (
            <TabIcon name="Kanban" focused={focused} color={color} />
          ),
        }}
      />
      {/* Авто — крон */}
      <Tab.Screen
        name="Cron"
        component={CronStack}
        options={{
          tabBarLabel: 'Авто',
          tabBarIcon: ({ focused, color }) => (
            <TabIcon name="Clock" focused={focused} color={color} />
          ),
        }}
      />
      {/* Настройки */}
      <Tab.Screen
        name="Settings"
        component={SettingsStack}
        options={{
          tabBarLabel: 'Настройки',
          tabBarIcon: ({ focused, color }) => (
            <TabIcon name="Settings" focused={focused} color={color} />
          ),
        }}
      />
    </Tab.Navigator>
  );
}

/** Каждый таб — свой стек, чтобы сохранять навигацию внутри таба */
function HomeStack({ initial = 'Home' }: { initial?: 'Home' | 'Desk' }) {
  return (
    <Stack.Navigator initialRouteName={initial}>
      <Stack.Screen name="Home" component={HomeScreen} options={{ headerShown: false }} />
      <Stack.Screen name="Search" component={SearchScreen} options={{ title: 'Search' }} />
      <Stack.Screen name="Memory" component={MemoryScreen} options={{ title: 'Память' }} />
      <Stack.Screen name="Projects" component={ProjectsScreen} options={{ title: 'Projects' }} />
      <Stack.Screen name="Project" component={ProjectScreen} options={{ title: 'Project' }} />
      <Stack.Screen name="GitChanges" component={GitChangesScreen} options={{ title: 'Изменения' }} />
      <Stack.Screen name="Mate" component={MateScreen} options={{ headerShown: false, animation: 'fade' }} />
      <Stack.Screen name="Desk" component={DeskScreen} options={{ headerShown: false, animation: 'fade' }} />
    </Stack.Navigator>
  );
}

function SessionsStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="Sessions" component={SessionsScreen} options={{ title: 'Все чаты' }} />
      <Stack.Screen name="Chat" component={ChatScreen} options={{ title: 'Chat' }} />
      <Stack.Screen name="Share" component={ShareScreen} options={{ title: 'Поделиться' }} />
      <Stack.Screen name="Record" component={RecordConversationScreen} options={{ title: 'Record conversation' }} />
    </Stack.Navigator>
  );
}

function TasksStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="Tasks" component={TasksScreen} options={{ title: 'Задачи' }} />
      <Stack.Screen
        name="TaskDetail"
        component={TaskDetailScreen}
        options={({ route }) => ({
          title: route.params.title ? `${route.params.title.slice(0, 24)}` : 'Task',
        })}
      />
    </Stack.Navigator>
  );
}

function CronStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="Cron" component={CronScreen} options={{ title: 'Автоматизация' }} />
    </Stack.Navigator>
  );
}

function SettingsStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: 'Настройки' }} />
      {/* The reference lives in the Settings stack (spec: no separate tab) and is opened from the
          chat header through the tab bar — `tabBarOf(navigation)` in ChatScreen. */}
      <Stack.Screen name="Commands" component={CommandsReferenceScreen} options={{ title: 'Команды' }} />
      <Stack.Screen name="Pair" component={PairScreen} options={{ headerShown: false }} />
    </Stack.Navigator>
  );
}

/** Иконки таб-бара */
interface TabIconProps {
  name: 'Home' | 'MessageSquare' | 'Kanban' | 'Clock' | 'Settings';
  focused: boolean;
  color: string;
}

function TabIcon({ name, focused, color }: TabIconProps) {
  const palette = usePalette();
  const size = 24;
  const strokeWidth = focused ? 2.5 : 2;

  const icons: Record<string, React.ReactElement> = {
    Home: <Home size={size} color={color} strokeWidth={strokeWidth} />,
    MessageSquare: <MessageSquare size={size} color={color} strokeWidth={strokeWidth} />,
    Kanban: <Kanban size={size} color={color} strokeWidth={strokeWidth} />,
    Clock: <Clock size={size} color={color} strokeWidth={strokeWidth} />,
    Settings: <Settings size={size} color={color} strokeWidth={strokeWidth} />,
  };

  return icons[name] ?? <Home size={size} color={color} strokeWidth={strokeWidth} />;
}