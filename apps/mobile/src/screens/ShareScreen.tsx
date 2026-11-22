/**
 * «Поделиться в Hermes» — the screen the Android share sheet opens.
 *
 * Top: what was shared (editable text, files copied into the app cache, dropped-file notes).
 * Bottom: where it goes — a new chat, a new chat inside a project, or a recent conversation.
 * Sending uses the existing `bridge.send`, so the message rides the same outbox, client message id
 * and retry path as anything typed in Chat; the screen then opens that chat.
 *
 * Not paired is a first-class state, like offline on Home: the shared content stays visible, the
 * reason is stated, and the one useful action is offered (pair, then share again).
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { ChevronRight, FileText, FolderOpen, Image as ImageIcon, Plus, X } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import type { Attachment } from '../bridge/types';
import { HermesShare } from '../../modules/hermes-share';
import type { ScreenProps } from '../navigation/types';
import { SessionRow } from './SessionsScreen';
import { clearShare, currentShare, subscribeShare } from '../share/inbox';
import {
  fileSize,
  shareLine,
  shareText,
  type ShareFile,
  type SharePayload,
} from '../share/payload';
import { shareTargets, type ShareTarget } from '../share/targets';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

export function ShareScreen({ navigation, route }: ScreenProps<'Share'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const first = currentShare(route.params?.shareId);
  const [payload, setPayload] = useState<SharePayload | null>(first);
  const [text, setText] = useState(() => (first ? shareText(first) : ''));
  const [files, setFiles] = useState<ShareFile[]>(() => first?.files ?? []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Another share while this screen is open: show the newest one instead of the stale one.
  useEffect(
    () =>
      subscribeShare((p) => {
        setPayload(p);
        setText(shareText(p));
        setFiles(p.files);
        setError(null);
      }),
    [],
  );

  // The same screen can be re-targeted by the intake (`navigate('Share', {shareId})`).
  useEffect(() => {
    const p = currentShare(route.params?.shareId);
    if (!p) return;
    setPayload(p);
    setText(shareText(p));
    setFiles(p.files);
  }, [route.params?.shareId]);

  // The mirror fills from the socket; a cold start straight into a share may beat it.
  useEffect(() => {
    if (bridge.pairing.token && bridge.mirror.sessions.length === 0) void bridge.refreshSessions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge.pairing.token]);

  const targets = useMemo(() => shareTargets(bridge.mirror), [bridge.mirror]);
  const unpaired = !bridge.pairing.token;
  const canSend = Boolean(text.trim() || files.length);

  const removeFile = (uri: string) => setFiles((cur) => cur.filter((f) => f.uri !== uri));

  const send = useCallback(
    async (t: ShareTarget) => {
      if (busy) return;
      const body = text.trim();
      const attachments: Attachment[] = files.map((f) => ({ uri: f.uri, name: f.name, mime: f.mime, size: f.size }));
      if (!body && !attachments.length) {
        setError('Нечего отправлять — добавьте текст или файл.');
        return;
      }
      // «Unlock to send»: ask before a chat is created or anything is queued.
      if (!(await bridge.confirmSend())) return;
      setBusy(t.key);
      setError(null);
      try {
        let sessionId = t.sessionId ?? null;
        let chatId = t.chatId ?? null;
        let title = t.title;
        if (!sessionId) {
          // A project share and a plain «Новый чат» both start a phone chat first.
          chatId = await bridge.newChat(t.project);
          title = t.project ? t.title : 'Новый чат';
        }
        await bridge.send(sessionId ? { sessionId } : { chatId }, body, attachments);
        if (payload) clearShare(payload.id);
        HermesShare.dismiss();
        navigation.replace('Chat', sessionId ? { sessionId, title } : { chatId: chatId ?? undefined, title });
      } catch (err) {
        setError(describeError(err, bridge.pairing.pcName));
      } finally {
        setBusy(null);
      }
    },
    [busy, text, files, payload, bridge, navigation],
  );

  if (!payload) {
    return (
      <View style={styles.centered}>
        <Text style={styles.title}>Нечего отправлять</Text>
        <Text style={styles.note}>Приложение не получило текст или файл из другого приложения.</Text>
        <Pressable style={styles.primary} onPress={() => navigation.replace('Home')} accessibilityRole="button">
          <Text style={styles.primaryText}>На главный экран</Text>
        </Pressable>
      </View>
    );
  }

  if (unpaired) {
    return (
      <View style={styles.centered}>
        <Text style={styles.title}>Телефон не привязан к ПК</Text>
        <Text style={styles.note}>
          «{shareLine(payload) || 'Содержимое'}» сохранится в приложении, но отправлять пока некуда. Привяжите этот
          телефон к Hermes на компьютере — и поделитесь ещё раз.
        </Text>
        <Pressable
          style={styles.primary}
          onPress={() => navigation.reset({ index: 0, routes: [{ name: 'Pair' }] })}
          accessibilityRole="button"
          testID="share-pair"
        >
          <Text style={styles.primaryText}>Привязать телефон</Text>
        </Pressable>
        <Pressable style={styles.secondary} onPress={() => navigation.replace('Home')} accessibilityRole="button">
          <Text style={styles.secondaryText}>Закрыть</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {/* ── what was shared ── */}
      <View style={styles.card}>
        <View style={styles.cardHead}>
          <FileText size={16} color={colors.muted} />
          <Text style={styles.cardHeadText}>{shareLine(payload) || 'содержимое'}</Text>
        </View>
        <TextInput
          value={text}
          onChangeText={setText}
          multiline
          placeholder="Текст сообщения"
          placeholderTextColor={colors.muted}
          style={[styles.input, !text && !files.length && styles.inputEmpty]}
          testID="share-text"
        />
        {files.map((f) => (
          <View key={f.uri} style={styles.fileRow}>
            {f.mime.startsWith('image/') ? (
              <ImageIcon size={16} color={colors.muted} />
            ) : (
              <FileText size={16} color={colors.muted} />
            )}
            <View style={styles.fileText}>
              <Text style={styles.fileName} numberOfLines={1}>
                {f.name}
              </Text>
              <Text style={styles.fileMeta}>{fileSize(f.size) || 'файл'}</Text>
            </View>
            <Pressable onPress={() => removeFile(f.uri)} hitSlop={10} accessibilityLabel={`Убрать ${f.name}`}>
              <X size={16} color={colors.muted} />
            </Pressable>
          </View>
        ))}
        {payload.dropped.map((d) => (
          <Text key={d} style={styles.warn}>
            {d}
          </Text>
        ))}
      </View>

      {bridge.connection !== 'online' ? (
        <Text style={styles.note}>
          {bridge.connection === 'connecting'
            ? 'Подключаемся к ПК…'
            : 'ПК сейчас недоступен: сообщение появится в выбранном чате и его можно будет повторить.'}
        </Text>
      ) : null}

      {/* ── where it goes ── */}
      <Text style={styles.section}>Куда отправить</Text>
      <TargetRow
        icon={<Plus size={18} color={colors.accent} />}
        title={targets.fresh.title}
        subtitle={targets.fresh.subtitle}
        busy={busy === targets.fresh.key}
        disabled={busy != null || !canSend}
        onPress={() => void send(targets.fresh)}
        testID="share-target-new"
      />
      {targets.projects.map((t) => (
        <TargetRow
          key={t.key}
          icon={<FolderOpen size={18} color={colors.accent} />}
          title={t.title}
          subtitle={t.subtitle}
          busy={busy === t.key}
          disabled={busy != null || !canSend}
          onPress={() => void send(t)}
          testID={t.key}
        />
      ))}

      <Text style={styles.section}>Последние чаты</Text>
      {targets.chats.length ? (
        targets.chats.map((t) =>
          t.session ? <SessionRow key={t.key} s={t.session} onPress={() => void send(t)} /> : null,
        )
      ) : (
        <Text style={styles.note}>Пока нет чатов — сообщение откроет новый.</Text>
      )}

      {error ? (
        <Text style={styles.error} testID="share-error">
          {error}
        </Text>
      ) : null}
      {busy ? <Text style={styles.sending}>Отправляем…</Text> : null}
    </ScrollView>
  );
}

function TargetRow({
  icon,
  title,
  subtitle,
  busy,
  disabled,
  onPress,
  testID,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  busy: boolean;
  disabled: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      testID={testID}
      accessibilityRole="button"
      style={({ pressed }) => [styles.target, pressed && styles.pressed, disabled && !busy ? styles.disabled : null]}
    >
      <View style={styles.targetIcon}>{icon}</View>
      <View style={styles.targetText}>
        <Text style={styles.targetTitle} numberOfLines={1}>
          {title}
        </Text>
        <Text style={styles.targetSub} numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      {busy ? <ActivityIndicator size="small" color={colors.accent} /> : <ChevronRight size={18} color={colors.muted} />}
    </Pressable>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  content: { padding: spacing.md, gap: spacing.sm, paddingBottom: spacing.xxl },
  centered: {
    flex: 1,
    padding: spacing.lg,
    justifyContent: 'center',
    gap: spacing.md,
    backgroundColor: colors.bg,
  },
  title: { color: colors.text, fontSize: type.sub, fontWeight: weight.semibold },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  cardHeadText: { color: colors.muted, fontSize: type.meta },
  input: {
    color: colors.text,
    fontSize: type.body,
    lineHeight: 22,
    minHeight: 64,
    maxHeight: 180,
    textAlignVertical: 'top',
    padding: 0,
  },
  inputEmpty: { minHeight: 40 },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  fileText: { flex: 1 },
  fileName: { color: colors.text, fontSize: type.meta },
  fileMeta: { color: colors.muted, fontSize: type.meta },
  warn: { color: colors.warnText, fontSize: type.meta },
  error: { color: colors.danger, fontSize: type.meta, marginTop: spacing.xs },
  sending: { color: colors.muted, fontSize: type.meta },
  note: { color: colors.muted, fontSize: type.meta, lineHeight: 18 },
  section: {
    color: colors.muted,
    fontSize: type.section,
    fontWeight: weight.semibold,
    textTransform: 'uppercase',
    marginTop: spacing.sm,
  },
  target: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  targetIcon: { width: 24, alignItems: 'center' },
  targetText: { flex: 1 },
  targetTitle: { color: colors.text, fontSize: type.body },
  targetSub: { color: colors.muted, fontSize: type.meta },
  disabled: { opacity: 0.5 },
  pressed: { opacity: 0.6 },
  primary: {
    backgroundColor: colors.accent,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryText: { color: colors.accentText, fontSize: type.body, fontWeight: weight.semibold },
  secondary: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  secondaryText: { color: colors.muted, fontSize: type.body },
});
