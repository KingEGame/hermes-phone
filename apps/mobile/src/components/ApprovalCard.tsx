import React, { useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { AlertTriangle, ShieldCheck } from 'lucide-react-native';
import type { ApprovalRequest } from '../bridge/types';
import { isExpired, timeLeft } from '../chat/actions';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

interface Props {
  approval: ApprovalRequest;
  /** False while offline: the PC has to be reachable to answer. */
  online: boolean;
  onResolve: (choice: string, text?: string) => Promise<void>;
}

const OTHER = '__other__';

/**
 * A decision the PC is waiting for: dangerous command, destructive slash command, or a `clarify`
 * question. Buttons are exactly the ones the gateway offered — labels and styles come from it.
 */
export function ApprovalCard({ approval, online, onResolve }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [otherText, setOtherText] = useState('');
  const [askingOther, setAskingOther] = useState(false);
  const expired = isExpired(approval.expiresAt);

  const answer = async (choice: string, text?: string) => {
    if (!online || expired) return;
    setBusy(choice);
    setError(null);
    try {
      await onResolve(choice, text);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const onAction = (choice: string) => {
    if (choice === OTHER) {
      setAskingOther(true);
      return;
    }
    void answer(choice);
  };

  return (
    <View style={styles.card} testID={`approval-${approval.id}`}>
      <View style={styles.head}>
        <AlertTriangle size={15} color={colors.warnText} />
        <Text style={styles.title} numberOfLines={2}>
          {approval.title}
        </Text>
        {approval.expiresAt ? <Text style={styles.timer}>{timeLeft(approval.expiresAt)}</Text> : null}
      </View>

      {approval.command ? (
        <Text style={styles.command} numberOfLines={4}>
          {approval.command}
        </Text>
      ) : null}
      {approval.text && approval.text !== approval.command ? (
        <Text style={styles.body} numberOfLines={6}>
          {approval.text}
        </Text>
      ) : null}

      {expired ? (
        <Text style={styles.muted}>Истекло — ответьте на ПК или дождитесь новой карточки.</Text>
      ) : !online ? (
        <Text style={styles.muted}>ПК недоступен: решение нужно принять на компьютере.</Text>
      ) : askingOther ? (
        <View style={styles.otherRow}>
          <TextInput
            style={styles.otherInput}
            value={otherText}
            onChangeText={setOtherText}
            placeholder="Свой ответ"
            placeholderTextColor={colors.muted}
            autoFocus
            onSubmitEditing={() => void answer(OTHER, otherText.trim())}
          />
          <Pressable
            style={[styles.btn, styles.primary, !otherText.trim() && { opacity: 0.5 }]}
            disabled={!otherText.trim() || busy != null}
            onPress={() => void answer(OTHER, otherText.trim())}
          >
            <Text style={styles.btnPrimaryText}>Отправить</Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.actions}>
          {approval.actions.map((a) => (
            <Pressable
              key={a.choice}
              style={[
                styles.btn,
                a.style === 'primary' ? styles.primary : a.style === 'danger' ? styles.danger : styles.ghost,
                busy != null && busy !== a.choice && { opacity: 0.5 },
              ]}
              disabled={busy != null}
              onPress={() => onAction(a.choice)}
              testID={`approval-${approval.id}-${a.choice}`}
            >
              {busy === a.choice ? (
                <ActivityIndicator size="small" color={a.style === 'primary' ? colors.onDark : colors.text} />
              ) : (
                <Text
                  style={[
                    styles.btnText,
                    a.style === 'primary' ? styles.btnPrimaryText : a.style === 'danger' ? styles.btnDangerText : null,
                  ]}
                  numberOfLines={1}
                >
                  {a.label}
                </Text>
              )}
            </Pressable>
          ))}
        </View>
      )}

      {error ? <Text style={styles.error}>{error}</Text> : null}
      {approval.kind === 'exec' ? (
        <View style={styles.footRow}>
          <ShieldCheck size={11} color={colors.muted} />
          <Text style={styles.muted}>Решение исполняется на ПК и видно во всех клиентах.</Text>
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  card: {
    backgroundColor: colors.warnSoft,
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.sm,
    gap: 6,
    marginHorizontal: spacing.sm,
    marginBottom: spacing.xxs,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { flex: 1, fontSize: type.meta, fontWeight: weight.semibold, color: colors.warnText },
  timer: { fontSize: 11, color: colors.warnText },
  command: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 12,
    color: colors.text,
    backgroundColor: colors.surface,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.xs,
    paddingVertical: 6,
  },
  body: { fontSize: 12, color: colors.text, lineHeight: 17 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingTop: 2 },
  btn: {
    minHeight: 38,
    minWidth: 88,
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
    borderRadius: radii.pill,
  },
  primary: { backgroundColor: colors.accent },
  danger: { backgroundColor: colors.dangerSoft, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.danger },
  ghost: { backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  btnText: { fontSize: type.meta, color: colors.text, fontWeight: weight.semibold },
  btnPrimaryText: { fontSize: type.meta, color: colors.onDark, fontWeight: weight.semibold },
  btnDangerText: { fontSize: type.meta, color: colors.dangerText, fontWeight: weight.semibold },
  otherRow: { flexDirection: 'row', gap: 6, alignItems: 'center' },
  otherInput: {
    flex: 1,
    backgroundColor: colors.surface,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.xs,
    paddingVertical: 7,
    fontSize: type.meta,
    color: colors.text,
  },
  footRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  muted: { fontSize: 11, color: colors.muted },
  error: { fontSize: 11, color: colors.dangerText },
});
