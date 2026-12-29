/**
 * Desktop `CommentComposer`: a note on the card. On a RUNNING card the worker polls its thread and
 * folds new notes into the live turn, so a plain note reaches the agent within seconds; the second
 * button posts the note AND releases the claim so the card restarts with the note in context (use it
 * when the current run has gone off the rails — it asks first, because it kills the run).
 */
import React, { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { ArrowUp, RotateCcw } from 'lucide-react-native';
import { MAX_COMMENT_CHARS, canRequeue, checkComment } from '../../kanban/actions';
import { ru } from '../../kanban/i18n';
import { radii, spacing, type, usePalette, useThemedStyles, type Palette } from '../../theme';

interface Props {
  status: string;
  pending: boolean;
  /** Resolves true when the PC took the note — the field is emptied only then. */
  onSubmit: (body: string, requeue: boolean) => Promise<boolean>;
}

export function CommentComposer({ status, pending, onSubmit }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [text, setText] = useState('');
  const running = canRequeue(status);
  const check = checkComment(text);
  const disabled = pending || !check.ok;

  const send = async (requeue: boolean) => {
    if (!check.ok || pending) return;
    if (await onSubmit(check.body, requeue)) setText('');
  };

  const requeue = () => {
    if (disabled) return;
    Alert.alert(ru.requeueWithNote, ru.requeueConfirm, [
      { text: ru.cancel, style: 'cancel' },
      { text: ru.requeueWithNote, style: 'destructive', onPress: () => void send(true) },
    ]);
  };

  return (
    <View style={styles.wrap} testID="kanban-composer">
      <View style={styles.inputRow}>
        <TextInput
          value={text}
          onChangeText={setText}
          placeholder={running ? ru.messageWorker : ru.addComment}
          placeholderTextColor={colors.muted}
          multiline
          maxLength={MAX_COMMENT_CHARS + 200}
          style={styles.input}
          editable={!pending}
          testID="kanban-composer-input"
        />
        <Pressable
          onPress={() => void send(false)}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={running ? ru.send : ru.comment}
          style={[styles.send, disabled && styles.sendOff]}
          testID="kanban-composer-send"
        >
          {pending ? <ActivityIndicator size="small" color={colors.accentText} /> : <ArrowUp size={18} color={colors.accentText} />}
        </Pressable>
      </View>
      {!check.ok && check.reason === 'too_long' ? <Text style={styles.warn}>Слишком длинная заметка (до {MAX_COMMENT_CHARS} символов).</Text> : null}
      {running ? (
        <View style={styles.requeueRow}>
          <Text style={styles.hint}>{ru.deliveredLive}</Text>
          <Pressable
            onPress={requeue}
            disabled={disabled}
            accessibilityRole="button"
            style={[styles.requeue, disabled && styles.sendOff]}
            testID="kanban-composer-requeue"
          >
            <RotateCcw size={13} color={colors.text} />
            <Text style={styles.requeueText}>{ru.requeueWithNote}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: { gap: spacing.xs },
    inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.xs },
    input: {
      flex: 1,
      minHeight: 44,
      maxHeight: 140,
      backgroundColor: colors.surfaceMuted,
      borderRadius: radii.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: 10,
      fontSize: type.body,
      color: colors.text,
      textAlignVertical: 'top',
    },
    send: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
    sendOff: { opacity: 0.4 },
    warn: { fontSize: 12, color: colors.dangerText },
    requeueRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.xs },
    hint: { flex: 1, fontSize: 11, color: colors.muted, lineHeight: 15 },
    requeue: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: 32,
      paddingHorizontal: 10,
      borderRadius: 6,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.borderStrong,
    },
    requeueText: { fontSize: 12, color: colors.text },
  });
