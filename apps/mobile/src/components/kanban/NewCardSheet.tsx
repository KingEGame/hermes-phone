/**
 * New card (desktop `board.tsx` create dialog): title, description, a priority, an assignee from the
 * PC's profiles, an optional parent from the board's open cards, and «сырая идея» (triage) so the
 * specifier agent rewrites it. The form is validated by `buildCreateRequest` before anything is sent;
 * the PC's own refusal (`ok:false`) is shown under the buttons and the form stays filled.
 *
 * The PC creates every card as ready (or triage with the flag); there is no `todo`/`blocked` target
 * from here — that is why only the Триаж and К запуску columns carry a «+».
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { X } from 'lucide-react-native';
import type { BridgeClient } from '../../bridge/client';
import { describeError } from '../../bridge/errors';
import type { KanbanAssignee, KanbanTask } from '../../bridge/types';
import {
  MAX_TITLE_CHARS,
  actionErrorText,
  buildCreateRequest,
  emptyCardForm,
  outcome,
  parentCandidates,
  type NewCardForm,
} from '../../kanban/actions';
import { shortId } from '../../kanban/board';
import { columnLabel, ru } from '../../kanban/i18n';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../../theme';
import { Avatar } from './Avatar';

interface Props {
  visible: boolean;
  client: BridgeClient;
  board: string;
  /** The column the «+» was tapped in (`triage` presets the triage switch); null = the screen's «+». */
  column: string | null;
  /** The board's cards, for the parent picker. */
  tasks: readonly KanbanTask[];
  pcName?: string | null;
  onClose: () => void;
  /** The PC created the card (`taskId` may be null if the CLI did not say). */
  onCreated: (taskId: string | null) => void;
}

export function NewCardSheet({ visible, client, board, column, tasks, pcName, onClose, onCreated }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [form, setForm] = useState<NewCardForm>(() => emptyCardForm(column === 'triage'));
  const [assignees, setAssignees] = useState<KanbanAssignee[] | null>(null);
  const [assigneesFailed, setAssigneesFailed] = useState(false);
  const [parentOpen, setParentOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edge-to-edge Android does not resize the window for the keyboard (the same reason ChatScreen pads
  // its composer): lift the sheet by the keyboard's height so the buttons stay reachable.
  const [keyboard, setKeyboard] = useState(0);
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvt, (e) => setKeyboard(e.endCoordinates.height));
    const hide = Keyboard.addListener(hideEvt, () => setKeyboard(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  // A fresh form every time the sheet opens, preset from the column it was opened in.
  useEffect(() => {
    if (!visible) return;
    setForm(emptyCardForm(column === 'triage'));
    setParentOpen(false);
    setError(null);
    setBusy(false);
  }, [visible, column]);

  // Who a card can be given to: asked once per opening; a failure only costs the picker.
  useEffect(() => {
    if (!visible) return undefined;
    let alive = true;
    setAssigneesFailed(false);
    client.kanbanAssignees(board).then(
      (res) => {
        if (!alive) return;
        setAssignees(res.ok ? res.items : []);
        setAssigneesFailed(!res.ok);
      },
      () => {
        if (!alive) return;
        setAssignees([]);
        setAssigneesFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [visible, client, board]);

  const parents = useMemo(() => parentCandidates(tasks), [tasks]);
  const set = useCallback(<K extends keyof NewCardForm>(key: K, value: NewCardForm[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setError(null);
  }, []);

  const submit = async () => {
    if (busy) return;
    const check = buildCreateRequest(form);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await client.kanbanCreate(board, check.request);
      const result = outcome(res, ru.createFailed);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      onCreated(res.taskId);
    } catch (err) {
      setError(actionErrorText(err, (e) => describeError(e, pcName)));
    } finally {
      setBusy(false);
    }
  };

  const title = column ? ru.newTaskIn(columnLabel(column)) : ru.newTask;
  const chosenParent = parents.find((t) => t.id === form.parent) ?? null;

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={busy ? undefined : onClose}>
      <View style={[styles.backdrop, { paddingBottom: keyboard }]}>
        <View style={[styles.sheet, keyboard > 0 && { maxHeight: '100%' }]} testID="kanban-new-sheet">
          <View style={styles.head}>
            <Text style={styles.headTitle}>{title}</Text>
            <Pressable onPress={onClose} disabled={busy} hitSlop={8} accessibilityLabel={ru.close} testID="kanban-new-close">
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>

          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
            <TextInput
              value={form.title}
              onChangeText={(v) => set('title', v)}
              placeholder={form.triage ? ru.titlePlaceholderTriage : ru.titlePlaceholder}
              placeholderTextColor={colors.muted}
              style={styles.input}
              maxLength={MAX_TITLE_CHARS + 50}
              autoFocus
              editable={!busy}
              testID="kanban-new-title"
            />
            <TextInput
              value={form.body}
              onChangeText={(v) => set('body', v)}
              placeholder={ru.descPlaceholder}
              placeholderTextColor={colors.muted}
              style={[styles.input, styles.multiline]}
              multiline
              editable={!busy}
              testID="kanban-new-body"
            />

            <View style={styles.switchRow}>
              <View style={styles.switchText}>
                <Text style={styles.label}>{ru.asTriage}</Text>
                <Text style={styles.hint}>{ru.asTriageHint}</Text>
              </View>
              <Switch value={form.triage} onValueChange={(v) => set('triage', v)} disabled={busy} testID="kanban-new-triage" />
            </View>

            <Text style={styles.label}>{ru.assignee}</Text>
            {assignees === null ? (
              <ActivityIndicator color={colors.accent} style={styles.spinner} />
            ) : (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
                <Chip label={ru.parkedOption} on={form.assignee === null} onPress={() => set('assignee', null)} testID="kanban-new-assignee-none" />
                {assignees.map((a) => (
                  <Chip
                    key={a.name}
                    label={a.name}
                    avatar={a.name}
                    on={form.assignee === a.name}
                    onPress={() => set('assignee', a.name)}
                    testID={`kanban-new-assignee-${a.name}`}
                  />
                ))}
              </ScrollView>
            )}
            {assigneesFailed ? <Text style={styles.hint}>{ru.assigneesFailed}</Text> : null}

            <Text style={styles.label}>{ru.priority}</Text>
            <TextInput
              value={form.priority}
              onChangeText={(v) => set('priority', v)}
              placeholder="0"
              placeholderTextColor={colors.muted}
              keyboardType="numbers-and-punctuation"
              style={[styles.input, styles.short]}
              editable={!busy}
              testID="kanban-new-priority"
            />

            <Text style={styles.label}>{ru.parent}</Text>
            <Pressable onPress={() => setParentOpen((o) => !o)} style={styles.input} disabled={busy} testID="kanban-new-parent">
              <Text style={chosenParent ? styles.value : styles.placeholder} numberOfLines={1}>
                {chosenParent ? `${chosenParent.title} · ${shortId(chosenParent.id)}` : ru.noParent}
              </Text>
            </Pressable>
            {parentOpen ? (
              <ScrollView style={styles.parents} nestedScrollEnabled>
                <Pressable onPress={() => { set('parent', null); setParentOpen(false); }} style={styles.parentRow}>
                  <Text style={styles.placeholder}>{ru.noParent}</Text>
                </Pressable>
                {parents.map((t) => (
                  <Pressable
                    key={t.id}
                    onPress={() => {
                      set('parent', t.id);
                      setParentOpen(false);
                    }}
                    style={styles.parentRow}
                    testID={`kanban-new-parent-${t.id}`}
                  >
                    <Text style={styles.value} numberOfLines={1}>
                      {t.title}
                    </Text>
                    <Text style={styles.hint}>
                      {columnLabel(t.status)} · {shortId(t.id)}
                    </Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : null}

            {error ? (
              <Text style={styles.error} testID="kanban-new-error">
                {error}
              </Text>
            ) : null}
          </ScrollView>

          <View style={styles.actions}>
            <Pressable onPress={onClose} disabled={busy} style={[styles.button, styles.ghost]} testID="kanban-new-cancel">
              <Text style={styles.ghostText}>{ru.cancel}</Text>
            </Pressable>
            <Pressable onPress={() => void submit()} disabled={busy} style={[styles.button, styles.primary, busy && styles.off]} testID="kanban-new-submit">
              {busy ? <ActivityIndicator color={colors.accentText} /> : <Text style={styles.primaryText}>{ru.createTask}</Text>}
            </Pressable>
          </View>
          {busy ? <Text style={styles.hint}>{ru.creating}</Text> : null}
        </View>
      </View>
    </Modal>
  );
}

function Chip({ label, on, onPress, avatar, testID }: { label: string; on: boolean; onPress: () => void; avatar?: string; testID?: string }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: on }} style={[styles.chip, on && styles.chipOn]} testID={testID}>
      {avatar ? <Avatar name={avatar} size={16} /> : null}
      <Text style={[styles.chipText, on && styles.chipTextOn]}>{label}</Text>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: { flex: 1, backgroundColor: colors.scrim, justifyContent: 'flex-end' },
    sheet: {
      maxHeight: '92%',
      backgroundColor: colors.surface,
      borderTopLeftRadius: radii.lg,
      borderTopRightRadius: radii.lg,
      padding: spacing.md,
      gap: spacing.xs,
    },
    head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    headTitle: { fontSize: type.sub, color: colors.text, fontWeight: weight.semibold },
    body: { gap: spacing.xs, paddingVertical: spacing.xs },
    input: {
      minHeight: 44,
      backgroundColor: colors.surfaceMuted,
      borderRadius: radii.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: 10,
      fontSize: type.body,
      color: colors.text,
      justifyContent: 'center',
    },
    multiline: { minHeight: 88, maxHeight: 180, textAlignVertical: 'top' },
    short: { width: 120 },
    label: { fontSize: type.section, color: colors.muted, fontWeight: weight.semibold, textTransform: 'uppercase', marginTop: spacing.xs },
    hint: { fontSize: 12, color: colors.muted, lineHeight: 16 },
    value: { fontSize: type.body, color: colors.text },
    placeholder: { fontSize: type.body, color: colors.muted },
    switchRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.xs },
    switchText: { flex: 1 },
    chips: { gap: spacing.xs, paddingVertical: 2 },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: 34,
      paddingHorizontal: 12,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceMuted,
    },
    chipOn: { backgroundColor: colors.accentSoft, borderWidth: 1, borderColor: colors.accentBorder },
    chipText: { fontSize: 13, color: colors.muted },
    chipTextOn: { color: colors.accent, fontWeight: weight.semibold },
    spinner: { alignSelf: 'flex-start', marginVertical: spacing.xs },
    parents: { maxHeight: 200, backgroundColor: colors.surfaceMuted, borderRadius: radii.sm },
    parentRow: { paddingHorizontal: spacing.sm, paddingVertical: 10, gap: 2 },
    error: { fontSize: type.meta, color: colors.dangerText, lineHeight: 18, marginTop: spacing.xs },
    actions: { flexDirection: 'row', gap: spacing.xs, justifyContent: 'flex-end', paddingTop: spacing.xs },
    button: { height: 44, minWidth: 96, paddingHorizontal: spacing.md, borderRadius: radii.sm, alignItems: 'center', justifyContent: 'center' },
    ghost: { backgroundColor: colors.surfaceMuted },
    ghostText: { fontSize: type.body, color: colors.text },
    primary: { backgroundColor: colors.accent },
    primaryText: { fontSize: type.body, color: colors.accentText, fontWeight: weight.semibold },
    off: { opacity: 0.6 },
  });
