import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowUp,
  Camera,
  ChevronDown,
  ChevronRight,
  FileText,
  GitBranch,
  HelpCircle,
  ImageIcon,
  Mic,
  Paperclip,
  Pause,
  Play,
  RotateCw,
  Slash,
  Sparkles,
  Square,
  Waves,
  Wrench,
  X,
} from 'lucide-react-native';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { humanSize, MAX_ATTACHMENT_BYTES, pickFiles, pickPhotos, takePhoto, totalBytes } from '../bridge/attachments';
import { requestRecordingPermission } from '../audio/recording';
import { holdMic } from '../audio/micLock';
import { HermesSpeech } from '../../modules/hermes-speech';
import { sttLanguageTag } from '../speech/language';
import { useSttLanguage } from '../speech/useSttLanguage';
import { draftKey, getDraft, setDraft as rememberDraft } from '../bridge/drafts';
import type { Attachment, Message, ModelCatalog, SlashCommand } from '../bridge/types';
import { Markdown } from '../components/Markdown';
import { ApprovalCard } from '../components/ApprovalCard';
import { ArtifactSheet } from '../components/ArtifactSheet';
import { GitDiffSheet } from '../components/GitDiffSheet';
import { LiveFeed } from '../components/LiveFeed';
import { ModelSheet } from '../components/ModelSheet';
import { SlashPalette } from '../components/SlashPalette';
import { useBridge } from '../bridge/BridgeProvider';
import { fileName, toolPath } from '../bridge/artifacts';
import { gitDiffTarget } from '../git/changes';
import { buildTranscript, resumeCommand, sessionTitle, sourceLabel, toolsLabel, type ChatItem } from '../bridge/format';
import { approvalsFor, findSessionByChat, liveFor, outboxFor, voiceFor, type LiveItem, type OutboxItem, type VoiceReply } from '../bridge/mirror';
import { SEND_MODES, showStop, toggleMode, wrapSend, type SendMode } from '../chat/actions';
import {
  VOICE_GRACE_MS,
  idleConversation,
  micDelayMs,
  reduceConversation,
  type ConversationEvent,
  type ConversationState,
} from '../chat/conversation';
import { ConversationOverlay } from '../components/ConversationOverlay';
import type { ScreenProps } from '../navigation/types';
import { tabBarOf } from '../navigation/crossTab';
import { formatClock, formatMessageTime } from '../chat/format';
import { pairVoiceReplies } from '../chat/voiceReply';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

type MediaSource = (path: string) => { uri: string; headers: Record<string, string> };

type Row =
  | (ChatItem & { voices?: VoiceReply[] })
  | { kind: 'pending'; key: string; item: OutboxItem }
  | { kind: 'live'; key: string; live: LiveItem }
  | { kind: 'voice'; key: string; voice: VoiceReply };

export function ChatScreen({ navigation, route }: ScreenProps<'Chat'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const { mirror } = bridge;
  const insets = useSafeAreaInsets();
  const [sessionId, setSessionId] = useState<string | undefined>(
    route.params.sessionId ?? (route.params.chatId ? findSessionByChat(mirror, route.params.chatId)?.id : undefined),
  );
  const [draft, setDraft] = useState(() => getDraft(draftKey(route.params.chatId ?? null)));
  // Drafts live per chat (module store), so switching chats and back restores them.
  const [draftStoreKey, setDraftStoreKey] = useState(() => draftKey(route.params.chatId ?? null));
  const applyDraft = (value: string) => {
    setDraft(value);
    rememberDraft(draftStoreKey, value);
  };
  const [files, setFiles] = useState<Attachment[]>([]);
  const applyDraftRef = useRef(applyDraft);
  applyDraftRef.current = applyDraft;
  const [attachOpen, setAttachOpen] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [listRef, setListRef] = useState<FlatList<Row> | null>(null);
  // The file a tool row's "Открыть" points at (null = closed).
  const [artifactPath, setArtifactPath] = useState<string | null>(null);
  /** The diff a `git diff` tool row's «Показать» opened (null = closed; `path` null = whole project). */
  const [diffTarget, setDiffTarget] = useState<{ path: string | null } | null>(null);
  const inputRef = useRef<TextInput>(null);

  const addFrom = async (pick: () => Promise<Attachment[]>) => {
    setAttachOpen(false);
    setAttachError(null);
    try {
      const got = await pick();
      const next = [...files, ...got].slice(0, 10);
      if (totalBytes(next) > MAX_ATTACHMENT_BYTES) {
        setAttachError('Files are over 25 MB together — send fewer at a time.');
        return;
      }
      setFiles(next);
    } catch (err) {
      setAttachError(err instanceof Error ? err.message : String(err));
    }
  };
  const [resolving, setResolving] = useState(false);

  const session = sessionId ? mirror.sessions.find((s) => s.id === sessionId) : undefined;
  const chatId = session?.chatId ?? route.params.chatId ?? null;
  const canSend = session ? session.canSend : Boolean(route.params.chatId);
  const messages = sessionId ? mirror.messages[sessionId] : undefined;
  const pending = outboxFor(mirror, chatId, sessionId);
  const live = liveFor(mirror, chatId, sessionId);
  const voice = voiceFor(mirror, chatId, sessionId);

  // Opening a chat re-reads the PC's unanswered cards so the card is there on arrival — no "refresh"
  // tap. The socket keeps it live afterwards; this covers frames missed while the phone was away.
  useEffect(() => {
    if (chatId || sessionId) void bridge.refreshApprovals();
  }, [bridge, chatId, sessionId]);

  // Restore / switch the stored draft when the chat (or its resolved session) changes.
  useEffect(() => {
    const key = draftKey(chatId, sessionId);
    if (key !== draftStoreKey) {
      setDraftStoreKey(key);
      setDraft(getDraft(key));
    }
  }, [chatId, sessionId, draftStoreKey]);

  // ── Slash commands + models (both come from the PC, same registries the desktop app reads) ──
  const [commands, setCommands] = useState<SlashCommand[]>([]);
  const [modelSheet, setModelSheet] = useState(false);
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);

  useEffect(() => {
    let alive = true;
    void bridge.client
      .commands()
      .then((r) => alive && setCommands(r.items))
      .catch(() => undefined);
    void bridge.client
      .models(sessionId)
      .then((c) => {
        if (alive) setCatalog(c);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge.client, sessionId]);

  const currentModel = pickedModel ?? session?.model ?? catalog?.current.model ?? '';

  const applyModel = useCallback(
    async (pick: { model: string; provider: string; reasoning?: string }) => {
      await bridge.client.setModel({ sessionId, chatId: sessionId ? undefined : chatId ?? undefined, ...pick });
      // The gateway owns the switch: it validates the provider, writes the session row and answers
      // over the WebSocket ("switched to …" or why it refused). The chip re-reads the truth instead
      // of trusting the tap — an unconnected provider must not leave a model the chat is not using.
      setPickedModel(pick.model);
      setTimeout(() => {
        void bridge.client
          .models(sessionId)
          .then((c) => {
            setCatalog(c);
            setPickedModel(null);
          })
          .catch(() => setPickedModel(null));
        void bridge.refreshSessions();
      }, 1800);
    },
    [bridge, chatId, sessionId],
  );

  // ── Keyboard: pad the composer by the keyboard height (edge-to-edge Android no longer resizes) ──
  const [keyboard, setKeyboard] = useState(0);
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvt, (e) => {
      setKeyboard(e.endCoordinates.height);
      setAttachOpen(false);
      // Inverted list: offset 0 is the newest message.
      listRef?.scrollToOffset({ offset: 0, animated: true });
    });
    const hide = Keyboard.addListener(hideEvt, () => {
      setKeyboard(0);
      listRef?.scrollToOffset({ offset: 0, animated: true });
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [listRef]);
  // Android: RN's reported height is the IME above the app window while SafeAreaView already keeps
  // the nav bar clear — the two together land on the keyboard's edge. Subtracting inset.bottom left
  // ~20dp of the composer under the keyboard (measured on a Pixel). iOS keeps the KAV convention.
  const keyboardPad =
    keyboard === 0 ? 0 : Platform.OS === 'ios' ? Math.max(0, keyboard - insets.bottom) : keyboard;

  // ── Dictation (on-device Android recognizer; text is inserted like typed text) ──
  const [sendMode, setSendMode] = useState<SendMode>('queue');
  const [listening, setListening] = useState(false);
  const speechBase = useRef('');
  /**
   * Settings → Dictation → language. The choice lives in AsyncStorage, but a recognizer is opened
   * from callbacks too (a silent utterance ends, the dialogue goes back to «слушаю»), and a callback
   * must not read a value one render behind — so the tag is resolved through a ref at the moment the
   * mic opens.
   */
  const { language: sttLanguage } = useSttLanguage();
  const sttRef = useRef(sttLanguage);
  sttRef.current = sttLanguage;
  // ── «Разговор»: hands-free dialogue. The reducer in src/chat/conversation.ts owns the phases; the
  // effects below only carry them out (open the mic, play the note, wait out the VAD pause).
  const [conv, setConv] = useState<ConversationState>(idleConversation);
  const convRef = useRef(conv);
  convRef.current = conv;
  /** Recognizer errors that also end in `onEnd` — the conversation effect decides, not `onError`. */
  const transient = useRef<string | null>(null);
  /** Set once the dialogue machinery exists below: a finalised utterance becomes a turn, not draft text. */
  const conversationSays = useRef<(text: string) => void>(() => undefined);
  /** The finalised result of the current listening turn was consumed — `onEnd` must not restart it. */
  const convHeard = useRef(false);
  /** When the current listening turn's recognizer started (guards the no-speech restart loop). */
  const micStartedAt = useRef(0);

  useEffect(() => {
    if (!HermesSpeech.available) return;
    const put = (text: string) => {
      const base = speechBase.current;
      const sep = base && !/\s$/.test(base) ? ' ' : '';
      applyDraftRef.current(`${base}${sep}${text}`);
    };
    const says = (text: string) => conversationSays.current(text);
    const offs = [
      HermesSpeech.on('onPartial', (b) => {
        const text = String(b.text ?? '');
        // While the screen is talking, partials only feed the composer; the user's turn is the final.
        if (convRef.current.phase !== 'idle') return;
        put(text);
      }),
      HermesSpeech.on('onResult', (b) => {
        const text = String(b.text ?? '').trim();
        setListening(false);
        if (convRef.current.phase === 'listening') {
          convHeard.current = true; // this turn was consumed; `onEnd` must not reopen the mic
          if (text) says(text); // the utterance is on its way to the PC → «думаю»
        } else if (text) put(text);
      }),
      HermesSpeech.on('onError', (b) => {
        const msg = String(b.message ?? '');
        setListening(false);
        if (convRef.current.phase === 'idle') {
          if (msg === 'permission') setAttachError('Microphone permission is needed for dictation.');
          else if (msg === 'unavailable') setAttachError('This phone has no speech recognition service installed.');
          else if (msg !== 'no-match' && msg !== 'no-speech' && msg !== 'client') setAttachError(`Dictation stopped (${msg}).`);
          return;
        }
        // In a dialogue only the errors that keep the mic alive matter here; the rest arrive with `onEnd`.
        if (msg === 'no-speech' || msg === 'no-match') transient.current = msg;
        else if (msg === 'permission') setConv((c) => reduceConversation(c, { type: 'micFailed', reason: 'Нужен доступ к микрофону.' }));
        else if (msg !== 'client') setConv((c) => reduceConversation(c, { type: 'micFailed', reason: `Микрофон: ${msg}` }));
      }),
      HermesSpeech.on('onEnd', () => {
        setListening(false);
        const why = transient.current;
        transient.current = null;
        if (convRef.current.phase !== 'listening') return;
        // The utterance went to the PC: the machine has already left «слушаю».
        if (convHeard.current) {
          convHeard.current = false;
          return;
        }
        if (why) {
          setConv((c) => reduceConversation(c, { type: 'ignored', reason: 'Не расслышал — повторите' }));
        }
        // Silence ended this utterance, not the dialogue: reopen the mic after a beat. The age check
        // keeps an engine that fails instantly from spinning the recognizer in a hot loop.
        if (Date.now() - micStartedAt.current > 500) {
          setTimeout(() => {
            if (convRef.current.phase !== 'listening') return;
            micStartedAt.current = Date.now();
            HermesSpeech.start(sttLanguageTag(sttRef.current));
          }, 350);
        }
      }),
    ];
    return () => offs.forEach((off) => off?.());
  }, []);

  const toggleDictation = useCallback(async () => {
    if (listening) {
      HermesSpeech.stop();
      setListening(false);
      return;
    }
    setAttachError(null);
    if (!(await requestRecordingPermission())) {
      setAttachError('Microphone permission is needed for dictation.');
      return;
    }
    speechBase.current = draft;
    if (HermesSpeech.start(sttLanguageTag(sttRef.current))) setListening(true);
  }, [draft, listening]);

  // Stop dictation when leaving the screen.
  useEffect(() => () => HermesSpeech.cancel(), []);

  // ── «Разговор»: a dialogue, not a screen ────────────────────────────────────────────────────
  // The reducer owns the phases; these effects only carry them out. Nothing here draws anything —
  // the overlay renders `conv` and the exit button.
  const convPlayer = useAudioPlayer(null);
  const convStatus = useAudioPlayerStatus(convPlayer);
  /** Highest message id when the turn was spoken: anything newer from Hermes is its reply. */
  const replyBase = useRef(0);
  /** The last spoken note already accounted for (a frame can repeat for the same turn). */
  const voiceBase = useRef<string | null>(null);
  const [convVoice, setConvVoice] = useState<VoiceReply | null>(null);

  const dispatchConv = useCallback((ev: ConversationEvent) => {
    setConv((prev) => reduceConversation(prev, ev));
  }, []);

  /**
   * «Unlock to send» (Settings → Security) lives in the provider so every screen that sends a
   * message asks the same question. A cancelled unlock cancels the send — the draft stays.
   */
  const allowedToSend = bridge.confirmSend;

  /** One finalised utterance becomes a turn: a new turn always starts from a clean baseline. */
  const speakToHermes = useCallback(
    (text: string) => {
      const said = text.trim();
      if (!said || (!sessionId && !chatId)) return;
      replyBase.current = messages?.length ? messages[messages.length - 1]!.id : 0;
      voiceBase.current = voice.length ? voice[voice.length - 1]!.liveId : null;
      setConvVoice(null);
      setConv((c) => reduceConversation(c, { type: 'heard', text: said }));
      void (async () => {
        // A cancelled unlock ends this turn like a failed mic: the dialogue keeps listening.
        if (!(await allowedToSend())) {
          setConv((c) =>
            reduceConversation(c, { type: 'ignored', reason: 'Заблокировано — разблокируйте, чтобы отправить' }),
          );
          return;
        }
        await bridge
          .send(sessionId ? { sessionId } : { chatId: chatId! }, said)
          .then(() => {
            // A phone chat becomes a session on its first message; its replies arrive on that session.
            if (!sessionId && chatId) {
              void bridge
                .resolveChat(chatId)
                .then((s) => s && setSessionId(s.id))
                .catch(() => undefined);
            }
          })
          .catch(() => undefined);
      })();
    },
    [allowedToSend, bridge, chatId, messages, sessionId, voice],
  );
  conversationSays.current = speakToHermes;

  const startConversation = useCallback(() => {
    if (!canSend) return;
    replyBase.current = messages?.length ? messages[messages.length - 1]!.id : 0;
    voiceBase.current = voice.length ? voice[voice.length - 1]!.liveId : null;
    setConvVoice(null);
    setAttachError(null);
    // A dialogue with a muted PC is a phone call with one side missing: turn the same switch Settings
    // shows on once, so every turn from here comes back spoken.
    if (!bridge.voiceReplies) void bridge.setVoiceReplies(true);
    setConv((c) => reduceConversation(c, { type: 'enter', chatId, sessionId: sessionId ?? null }));
  }, [bridge, canSend, chatId, messages, sessionId, voice]);

  const exitConversation = useCallback(() => {
    HermesSpeech.cancel();
    try {
      convPlayer.pause();
    } catch {
      // the player may never have loaded anything
    }
    setConvVoice(null);
    setConv((c) => reduceConversation(c, { type: 'exit' }));
  }, [convPlayer]);

  // The persisted reply: its text has to be on screen before anything is spoken.
  useEffect(() => {
    if (conv.phase !== 'thinking') return;
    if ((messages ?? []).some((m) => m.role === 'assistant' && m.id > replyBase.current)) {
      dispatchConv({ type: 'reply', chatId, sessionId: sessionId ?? null });
    }
  }, [conv.phase, messages, chatId, sessionId, dispatchConv]);

  // The PC's spoken note for this turn.
  useEffect(() => {
    if (conv.phase !== 'thinking' && conv.phase !== 'speaking') return;
    const newest = voice[voice.length - 1];
    if (!newest || newest.liveId === voiceBase.current) return;
    voiceBase.current = newest.liveId;
    setConvVoice(newest);
    dispatchConv({ type: 'voice', chatId, sessionId: sessionId ?? null });
  }, [conv.phase, voice, chatId, sessionId, dispatchConv]);

  // A reply that never gets a voice (TTS off on the PC, a model that cannot speak) must not freeze
  // the dialogue: after the grace window the floor returns to the user.
  useEffect(() => {
    if (conv.phase !== 'thinking' || !conv.reply) return;
    const t = setTimeout(() => dispatchConv({ type: 'silent' }), VOICE_GRACE_MS);
    return () => clearTimeout(t);
  }, [conv.phase, conv.reply, conv.at, dispatchConv]);

  // «Говорю»: play this turn's note through the same authenticated media URL the row player uses.
  useEffect(() => {
    if (conv.phase !== 'speaking' || !convVoice) return;
    try {
      convPlayer.replace(bridge.client.mediaSource(convVoice.path));
      convPlayer.play();
    } catch {
      dispatchConv({ type: 'voiceFailed', reason: 'Озвучка не проигралась' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.phase, convVoice?.liveId]);

  // End of the note → back to listening; the reducer's `resumeAt` holds the 1.5 s VAD pause.
  useEffect(() => {
    if (conv.phase !== 'speaking') return;
    if (convStatus.error) {
      dispatchConv({ type: 'voiceFailed', reason: 'Озвучка не проигралась' });
      return;
    }
    const done =
      convStatus.didJustFinish || (convStatus.duration > 0 && convStatus.currentTime >= convStatus.duration - 0.08);
    if (done) dispatchConv({ type: 'played' });
  }, [
    conv.phase,
    convStatus.didJustFinish,
    convStatus.currentTime,
    convStatus.duration,
    convStatus.error,
    dispatchConv,
  ]);

  // «Слушаю»: open the mic (after the VAD pause) and close it the moment the turn moves on.
  useEffect(() => {
    if (conv.phase !== 'listening') {
      if (conv.phase !== 'idle') HermesSpeech.cancel();
      return;
    }
    if (!HermesSpeech.available) {
      dispatchConv({ type: 'micFailed', reason: 'На этом телефоне нет распознавания речи' });
      return;
    }
    let cancelled = false;
    const open = async () => {
      const allowed = await requestRecordingPermission();
      if (cancelled) return;
      if (!allowed) {
        dispatchConv({ type: 'micFailed', reason: 'Нужен доступ к микрофону.' });
        return;
      }
      convHeard.current = false;
      micStartedAt.current = Date.now();
      if (!HermesSpeech.start(sttLanguageTag(sttRef.current))) dispatchConv({ type: 'micFailed', reason: 'Микрофон не включился' });
    };
    const t = setTimeout(() => void open(), micDelayMs(conv));
    return () => {
      cancelled = true;
      clearTimeout(t);
      // Leaving «слушаю»: the recogniser must not hold the mic while Hermes thinks or speaks.
      HermesSpeech.cancel();
    };
  }, [conv.phase, conv.resumeAt, dispatchConv]);

  // The mic has one owner at a time: a running dialogue or dictation makes the wake word stand down.
  const dialogueOn = conv.phase !== 'idle';
  useEffect(() => {
    if (!dialogueOn) return;
    return holdMic();
  }, [dialogueOn]);
  useEffect(() => {
    if (!listening) return;
    return holdMic();
  }, [listening]);

  // A wake word (root hook) opens the chat with a fresh `conversation` stamp; each stamp runs once.
  const wakeStarted = useRef<number | null>(null);
  const startConversationRef = useRef(startConversation);
  startConversationRef.current = startConversation;
  useEffect(() => {
    const at = route.params.conversation;
    if (!at || wakeStarted.current === at) return;
    wakeStarted.current = at;
    startConversationRef.current();
  }, [route.params.conversation]);

  /**
   * Home's «Диктовка» opens a fresh chat with the mic already running. The start is deferred one
   * frame so the screen is mounted (and the permission dialog has somewhere to land); a ref keeps
   * it to once per visit even though `toggleDictation` changes identity as the draft grows.
   */
  const dictateStarted = useRef(false);
  const startDictation = useRef(toggleDictation);
  startDictation.current = toggleDictation;
  useEffect(() => {
    if (!route.params.dictate || dictateStarted.current) return;
    dictateStarted.current = true;
    const t = setTimeout(() => void startDictation.current(), 400);
    return () => clearTimeout(t);
  }, [route.params.dictate]);

  // A phone chat turns into a session once the Gateway picks up the first message.
  useEffect(() => {
    if (sessionId || !chatId) return;
    const known = findSessionByChat(mirror, chatId);
    if (known) setSessionId(known.id);
  }, [mirror, chatId, sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    void bridge.openSession(sessionId);
    return () => bridge.closeSession(sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <View style={{ maxWidth: 240 }}>
          <Text style={styles.hTitle} numberOfLines={1}>
            {session ? sessionTitle(session) : (route.params.title ?? 'New chat')}
          </Text>
          <Text style={styles.hSub} numberOfLines={1}>
            {[session ? sourceLabel(session.source) : 'Phone', session?.project?.name ?? route.params.project]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </View>
      ),
      headerRight: () => (
        <View style={styles.hActions}>
          {/* The reference lives in the Settings tab's stack, so the tap names both the tab and the
              screen inside it; a bare navigate would stop at the tab bar. Read-only, so it is offered
              even before the chat can send. */}
          <Pressable
            style={({ pressed }) => [styles.hIcon, pressed && { backgroundColor: colors.accentSoft }]}
            onPress={() => tabBarOf(navigation)?.navigate('Settings', { screen: 'Commands' })}
            hitSlop={6}
            testID="chat-commands"
            accessibilityLabel="Справочник слэш-команд"
          >
            <HelpCircle size={18} color={colors.accent} />
          </Pressable>
          {canSend || session ? (
            <Pressable
              style={({ pressed }) => [styles.modelPill, pressed && { backgroundColor: colors.accentSoft }]}
              onPress={() => setModelSheet(true)}
              testID="chat-model"
              accessibilityLabel="Choose model for this chat"
            >
              <Sparkles size={13} color={colors.accent} />
              <Text style={styles.modelPillText} numberOfLines={1}>
                {shortModel(currentModel) || 'Model'}
              </Text>
              <ChevronDown size={12} color={colors.accent} />
            </Pressable>
          ) : null}
        </View>
      ),
    });
  }, [navigation, session, route.params.title, route.params.project, currentModel, canSend]);

  // The dialogue is the screen: while it runs the chat header goes away, leaving the ring and the
  // one button — nothing to aim at, nothing to scroll.
  useLayoutEffect(() => {
    navigation.setOptions({ headerShown: conv.phase === 'idle' });
    return () => navigation.setOptions({ headerShown: true });
  }, [navigation, conv.phase]);

  const rows: Row[] = useMemo(() => {
    // The text is the bubble; a spoken reply rides on it as a ▶. Only a voice note with no text of
    // its own (yet) keeps a bubble.
    const items = buildTranscript(messages ?? []);
    const paired = pairVoiceReplies(items, voice);
    const base: Row[] = items.map((it) => (paired.byKey[it.key] ? { ...it, voices: paired.byKey[it.key] } : it));
    for (const item of pending) base.push({ kind: 'pending', key: `p${item.clientMessageId}`, item });
    for (const l of live) if (l.text.trim()) base.push({ kind: 'live', key: `l${l.liveId}`, live: l });
    for (const v of paired.orphans) base.push({ kind: 'voice', key: `v${v.liveId}`, voice: v });
    return base.reverse(); // inverted list: newest first
  }, [messages, pending, live, voice]);

  const approvals = approvalsFor(mirror, chatId, sessionId);
  const streaming = live.some((l) => l.duringTurn && !l.final && l.text.trim());
  const working =
    !streaming && (session?.status === 'working' || (!session && pending.some((p) => p.state === 'sent')));

  /** Stop is a plain gateway command; the busy path interrupts the turn before dispatching it. */
  const onStop = () => {
    void bridge.send(sessionId ? { sessionId } : { chatId }, '/stop');
  };

  const onSend = async () => {
    const raw = draft.trim();
    const text = wrapSend(raw, sendMode, working);
    if ((!text && !files.length) || (!sessionId && !chatId)) return;
    // Ask before the composer is cleared: a cancelled unlock must not eat what was typed.
    if (!(await allowedToSend())) return;
    const toSend = files;
    setDraft('');
    rememberDraft(draftStoreKey, '');
    setFiles([]);
    setAttachOpen(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await bridge.send(sessionId ? { sessionId } : { chatId }, text, toSend);
    if (!sessionId && chatId && !resolving) {
      setResolving(true);
      const s = await bridge.resolveChat(chatId);
      setResolving(false);
      if (s) setSessionId(s.id);
    }
  };

  const onPalettePick = (next: string, command?: SlashCommand) => {
    if (command?.destructive) {
      Alert.alert(`/${command.name}`, `${command.description}\n\nThis changes this chat on the PC.`, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Run', style: 'destructive', onPress: () => applyDraft(next) },
      ]);
      return;
    }
    applyDraft(next);
  };

  const showPalette = canSend && commands.length > 0 && draft.startsWith('/');

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <View style={[styles.fill, { paddingBottom: keyboardPad }]}>
        {bridge.connection !== 'online' ? (
          <View style={styles.banner}>
            <Text style={styles.bannerText}>
              {bridge.connection === 'revoked'
                ? 'The PC no longer accepts this phone — pair again in Settings.'
                : 'Not connected to the PC — showing what was synced. New replies appear when it reconnects.'}
            </Text>
          </View>
        ) : null}

        {sessionId && !messages ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : (
          <FlatList
            ref={(r) => setListRef(r)}
            inverted
            data={rows}
            keyExtractor={(r) => r.key}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
            renderItem={({ item }) => (
              <RowView
                row={item}
                onRetry={bridge.retry}
                onDiscard={bridge.discard}
                mediaSource={bridge.client.mediaSource}
                onOpenArtifact={setArtifactPath}
                onShowDiff={session?.project ? (path) => setDiffTarget({ path }) : undefined}
              />
            )}
            contentContainerStyle={styles.list}
            ListHeaderComponent={working ? <WorkingRow /> : null}
            ListEmptyComponent={
              !sessionId ? (
                // RN 0.86+ inverted lists bottom-anchor without mirroring pixels,
                // so the old scaleY(-1) un-flip would render this text upside down.
                <View style={styles.center}>
                  <Text style={styles.emptyTitle}>Ask Hermes anything</Text>
                  <Text style={styles.emptyText}>
                    This chat is stored on the PC. Type / for commands, hold the mic to dictate, tap the model
                    chip to switch models.
                  </Text>
                </View>
              ) : null
            }
          />
        )}

        {canSend && session && session.source !== 'phone' ? (
          <Text style={styles.origin} numberOfLines={1}>
            Continuing a {sourceLabel(session.source)} session · also on PC: {resumeCommand(session.id)}
          </Text>
        ) : null}
        {live.some((l) => l.duringTurn) ? <LiveFeed items={live.filter((l) => l.duringTurn)} /> : null}
        {approvals.map((a) => (
          <ApprovalCard
            key={a.id}
            approval={a}
            online={bridge.connection === 'online'}
            onResolve={(choice, text) => bridge.resolveApproval(a.id, choice, text)}
          />
        ))}
        {canSend && showStop(working) ? (
          <View style={styles.workingBar}>
            <Text style={styles.workingBarText} numberOfLines={1}>
              {SEND_MODES[sendMode].hint}
            </Text>
            <Pressable style={styles.modeChip} onPress={() => setSendMode((m) => toggleMode(m))} testID="send-mode">
              <Text style={styles.modeChipText}>{SEND_MODES[sendMode].label}</Text>
            </Pressable>
            <Pressable style={styles.stopChip} onPress={onStop} testID="chat-stop">
              <Square size={12} color={colors.onDark} />
              <Text style={styles.stopChipText}>Стоп</Text>
            </Pressable>
          </View>
        ) : null}
        {canSend && (files.length || attachError) ? (
          <View style={styles.attachBar}>
            {files.map((f, i) => (
              <View key={`${f.uri}${i}`} style={styles.attachChip}>
                {f.mime.startsWith('image/') ? (
                  <Image source={{ uri: f.uri }} style={styles.thumb} />
                ) : (
                  <FileText size={16} color={colors.muted} />
                )}
                <Text style={styles.attachName} numberOfLines={1}>
                  {f.name}
                  {f.size ? ` · ${humanSize(f.size)}` : ''}
                </Text>
                <Pressable onPress={() => setFiles(files.filter((_, j) => j !== i))} hitSlop={8} accessibilityLabel="Remove">
                  <X size={14} color={colors.muted} />
                </Pressable>
              </View>
            ))}
            {attachError ? <Text style={styles.failText}>{attachError}</Text> : null}
          </View>
        ) : null}
        {canSend && attachOpen ? (
          <View style={styles.attachMenu}>
            <Pressable style={styles.attachOpt} onPress={() => void addFrom(pickPhotos)} testID="attach-photos">
              <ImageIcon size={20} color={colors.text} />
              <Text style={styles.attachOptText}>Photos</Text>
            </Pressable>
            <Pressable style={styles.attachOpt} onPress={() => void addFrom(takePhoto)} testID="attach-camera">
              <Camera size={20} color={colors.text} />
              <Text style={styles.attachOptText}>Camera</Text>
            </Pressable>
            <Pressable style={styles.attachOpt} onPress={() => void addFrom(pickFiles)} testID="attach-files">
              <FileText size={20} color={colors.text} />
              <Text style={styles.attachOptText}>File</Text>
            </Pressable>
          </View>
        ) : null}
        {showPalette ? (
          <SlashPalette
            draft={draft}
            commands={commands}
            onPick={(next, command) => onPalettePick(next, command)}
          />
        ) : null}
        {canSend && HermesSpeech.available && conv.phase === 'idle' ? (
          <Pressable style={styles.convStart} onPress={startConversation} testID="chat-conversation">
            <Waves size={16} color={colors.accent} />
            <Text style={styles.convStartText}>Разговор · говорите, отвечу голосом</Text>
          </Pressable>
        ) : null}
        {canSend ? (
          <View style={styles.composer}>
            <Pressable
              style={styles.clip}
              onPress={() => {
                applyDraft(draft.startsWith('/') ? draft : `/${draft}`);
                inputRef.current?.focus();
              }}
              testID="chat-slash"
              accessibilityLabel="Commands"
              hitSlop={6}
            >
              <Slash size={19} color={draft.startsWith('/') ? colors.accent : colors.muted} />
            </Pressable>
            <Pressable
              style={styles.clip}
              onPress={() => setAttachOpen((v) => !v)}
              testID="chat-attach"
              accessibilityLabel="Attach"
              hitSlop={6}
            >
              <Paperclip size={20} color={attachOpen ? colors.accent : colors.muted} />
            </Pressable>
            <TextInput
              ref={inputRef}
              style={styles.input}
              value={draft}
              onChangeText={applyDraft}
              placeholder={listening ? 'Listening…' : 'Message Hermes — / for commands'}
              placeholderTextColor={colors.muted}
              multiline
              testID="chat-input"
            />
            {HermesSpeech.available ? (
              <Pressable
                style={[styles.mic, listening && styles.micLive]}
                onPress={() => void toggleDictation()}
                testID="chat-mic"
                accessibilityLabel={listening ? 'Stop dictation' : 'Dictate'}
                hitSlop={4}
              >
                {listening ? <Square size={16} color={colors.onDark} /> : <Mic size={20} color={colors.muted} />}
              </Pressable>
            ) : null}
            <Pressable
              style={[styles.send, !draft.trim() && !files.length && { opacity: 0.4 }]}
              disabled={!draft.trim() && !files.length}
              onPress={() => void onSend()}
              testID="chat-send"
              accessibilityLabel="Send"
            >
              <ArrowUp size={20} color={colors.onDark} />
            </Pressable>
          </View>
        ) : session ? (
          <View style={styles.readonly}>
            <Text style={styles.readonlyText}>
              Internal {sourceLabel(session.source)} session — read-only. Inspect on the PC with
            </Text>
            <Text selectable style={styles.cmd}>
              {resumeCommand(session.id)}
            </Text>
          </View>
        ) : null}
      </View>
      <ModelSheet
        visible={modelSheet}
        client={bridge.client}
        sessionId={sessionId}
        chatId={chatId ?? undefined}
        current={currentModel}
        onClose={() => setModelSheet(false)}
        onPicked={applyModel}
      />
      <ArtifactSheet path={artifactPath} client={bridge.client} onClose={() => setArtifactPath(null)} />
      {session?.project ? (
        <GitDiffSheet
          visible={diffTarget !== null}
          project={session.project.slug}
          path={diffTarget?.path ?? null}
          title={session.project.name}
          client={bridge.client}
          onClose={() => setDiffTarget(null)}
        />
      ) : null}
      {conv.phase !== 'idle' ? <ConversationOverlay state={conv} onExit={exitConversation} /> : null}
    </SafeAreaView>
  );
}

function shortModel(model: string): string {
  if (!model) return '';
  const tail = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model;
  return tail.length > 22 ? `${tail.slice(0, 21)}…` : tail;
}

function WorkingRow() {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  return (
    <View style={styles.workingRow}>
      <ActivityIndicator size="small" color={colors.accent} />
      <Text style={styles.workingText}>Hermes is working…</Text>
    </View>
  );
}

function RowView({
  row,
  onRetry,
  onDiscard,
  mediaSource,
  onOpenArtifact,
  onShowDiff,
}: {
  row: Row;
  onRetry: (id: string) => Promise<void>;
  onDiscard: (id: string) => void;
  mediaSource: MediaSource;
  onOpenArtifact: (path: string) => void;
  /** Present when this chat belongs to a project: a `git diff` tool row gets its «Показать». */
  onShowDiff?: (path: string | null) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  if (row.kind === 'notice') {
    return (
      <View style={styles.notice}>
        <Text style={styles.noticeText}>{row.text}</Text>
      </View>
    );
  }
  if (row.kind === 'tools') {
    return <ToolsRow row={row} onOpenArtifact={onOpenArtifact} onShowDiff={onShowDiff} />;
  }
  if (row.kind === 'live') {
    const l = row.live;
    if (!l.duringTurn) {
      return (
        <View style={styles.notice}>
          <Markdown source={l.text} />
        </View>
      );
    }
    return (
      <View style={styles.assistant}>
        <Markdown source={l.text} />
        <Text style={styles.meta}>{l.final ? 'Saving…' : 'Typing…'}</Text>
      </View>
    );
  }
  if (row.kind === 'voice') {
    const v = row.voice;
    return (
      <View style={styles.assistant}>
        <VoicePlayer source={mediaSource(v.path)} label={v.name} />
        {v.caption ? <Text style={styles.voiceCaption}>{v.caption}</Text> : null}
      </View>
    );
  }
  if (row.kind === 'pending') {
    const { item } = row;
    return (
      <View style={styles.userWrap}>
        <View style={[styles.userBubble, item.state === 'failed' && styles.failedBubble]}>
          {item.text ? <Text style={styles.userText}>{item.text}</Text> : null}
          {item.attachments?.length ? (
            <Text style={styles.attachLine}>
              📎 {item.attachments.map((a) => a.name).join(', ')}
            </Text>
          ) : null}
        </View>
        {item.state === 'failed' ? (
          <View style={styles.failRow}>
            <Text style={styles.failText} numberOfLines={2}>
              {item.error ?? 'Not sent'}
            </Text>
            <Pressable onPress={() => void onRetry(item.clientMessageId)} hitSlop={8} accessibilityLabel="Retry">
              <RotateCw size={16} color={colors.accent} />
            </Pressable>
            <Pressable onPress={() => onDiscard(item.clientMessageId)} hitSlop={8} accessibilityLabel="Discard">
              <X size={16} color={colors.muted} />
            </Pressable>
          </View>
        ) : item.state === 'queued' ? (
          // The PC is unreachable: the message is safe in the durable queue and goes out by itself
          // on the next hello — no error, just the wait and a way to cancel it.
          <View style={styles.failRow}>
            <Text style={styles.meta} numberOfLines={1}>
              Ждёт ПК · отправится, когда ПК появится
            </Text>
            <Pressable
              onPress={() => onDiscard(item.clientMessageId)}
              hitSlop={8}
              accessibilityLabel="Delete queued message"
            >
              <X size={14} color={colors.muted} />
            </Pressable>
          </View>
        ) : (
          <Text style={styles.meta}>{item.state === 'sending' ? 'Sending…' : 'Delivered to PC'}</Text>
        )}
      </View>
    );
  }
  const m = row.message;
  if (m.role === 'user') {
    return (
      <View style={styles.userWrap}>
        <View style={styles.userBubble}>
          {m.content ? <Markdown source={m.content} /> : null}
          {m.media?.length ? <MediaStrip media={m.media} mediaSource={mediaSource} /> : null}
        </View>
        <Text style={styles.meta}>{formatMessageTime(m.createdAt)}</Text>
      </View>
    );
  }
  return (
    <View style={styles.assistant}>
      {m.reasoning ? <ReasoningBlock text={m.reasoning} /> : null}
      {m.content ? <Markdown source={m.content} /> : null}
      <View style={styles.metaRow}>
        <Text style={styles.meta}>{formatMessageTime(m.createdAt)}</Text>
        {row.voices?.map((v, i) => (
          <VoiceChip key={v.liveId} source={mediaSource(v.path)} label={v.name} index={row.voices!.length > 1 ? i + 1 : 0} />
        ))}
      </View>
    </View>
  );
}

function MediaStrip({
  media,
  mediaSource,
}: {
  media: NonNullable<Message['media']>;
  mediaSource: MediaSource;
}) {
  const styles = useThemedStyles(makeStyles);
  const images = media.filter((m) => m.kind === 'image');
  const others = media.filter((m) => m.kind !== 'image');
  return (
    <View style={{ gap: 4, marginTop: 4 }}>
      {images.length ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
          {images.map((m) => (
            <Image key={m.path} source={mediaSource(m.path)} style={styles.mediaImage} resizeMode="cover" />
          ))}
        </ScrollView>
      ) : null}
      {others.map((m) =>
        m.kind === 'audio' ? (
          <VoicePlayer key={m.path} source={mediaSource(m.path)} label={m.name} />
        ) : (
          <Text key={m.path} style={styles.attachLine}>
            📎 {m.name}
          </Text>
        ),
      )}
    </View>
  );
}

function useVoicePlayback(source: { uri: string; headers: Record<string, string> }) {
  const player = useAudioPlayer(source);
  const status = useAudioPlayerStatus(player);
  const duration = status.duration > 0 ? status.duration : 0;
  const done = status.didJustFinish || (duration > 0 && status.currentTime >= duration - 0.05);
  const progress = duration > 0 ? Math.min(1, status.currentTime / duration) : 0;

  const toggle = () => {
    if (status.playing) {
      player.pause();
      return;
    }
    // Played to the end once: start over instead of sitting on the tail.
    if (done) player.seekTo(0);
    player.play();
  };
  return { status, duration, progress, toggle };
}

/**
 * The spoken copy of a text reply: a small ▶ / ⏸ next to the message time, not a bubble of its own
 * (the transcript is the text; this only plays what the PC also said aloud).
 */
function VoiceChip({
  source,
  label,
  index,
}: {
  source: { uri: string; headers: Record<string, string> };
  label?: string;
  /** 1-based when one reply has several notes, 0 when there is just one. */
  index: number;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const { status, toggle } = useVoicePlayback(source);
  return (
    <Pressable
      onPress={toggle}
      style={styles.voiceChip}
      hitSlop={8}
      accessibilityLabel={status.playing ? 'Pause voice reply' : 'Play voice reply'}
      accessibilityHint={label}
      testID="voice-chip"
    >
      {status.playing ? <Pause size={11} color={colors.accent} /> : <Play size={11} color={colors.accent} />}
      <Text style={styles.voiceChipText}>{status.error ? 'ошибка' : index ? `озвучка ${index}` : 'озвучка'}</Text>
    </Pressable>
  );
}

/**
 * One playable voice note: ▶ / ⏸, a thin progress bar and mm:ss. `useAudioPlayer` is given the
 * authenticated media source (token + the address in use), and the header travels with the request,
 * so the PC's /v1/media answers like any other file fetch.
 */
function VoicePlayer({ source, label }: { source: { uri: string; headers: Record<string, string> }; label?: string }) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const { status, duration, progress, toggle } = useVoicePlayback(source);

  return (
    <Pressable
      onPress={toggle}
      style={styles.voicePill}
      accessibilityLabel={status.playing ? 'Pause voice reply' : 'Play voice reply'}
      accessibilityHint={label}
      testID="voice-play"
    >
      <View style={styles.voiceBtn}>
        {status.playing ? <Pause size={13} color={colors.onDark} /> : <Play size={13} color={colors.onDark} />}
      </View>
      <View style={styles.voiceBar}>
        <View style={[styles.voiceBarFill, { width: `${Math.round(progress * 100)}%` }]} />
      </View>
      <Text style={styles.voiceTime}>
        {status.error ? 'ошибка' : (status.currentTime > 0 || status.playing ? formatClock(status.currentTime) : formatClock(duration)) || '—'}
      </Text>
    </Pressable>
  );
}

function ReasoningBlock({ text }: { text: string }) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [open, setOpen] = useState(false);
  return (
    <Pressable onPress={() => setOpen((v) => !v)} style={styles.reasoning} accessibilityLabel="Toggle reasoning">
      <View style={styles.reasoningHead}>
        {open ? <ChevronDown size={13} color={colors.muted} /> : <ChevronRight size={13} color={colors.muted} />}
        <Text style={styles.reasoningTitle}>Reasoning</Text>
      </View>
      {open ? <Text style={styles.reasoningText}>{text}</Text> : null}
    </Pressable>
  );
}

function ToolsRow({
  row,
  onOpenArtifact,
  onShowDiff,
}: {
  row: Extract<ChatItem, { kind: 'tools' }>;
  onOpenArtifact: (path: string) => void;
  onShowDiff?: (path: string | null) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [open, setOpen] = useState(false);
  const detail = row.calls.length > 0;
  return (
    <Pressable
      onPress={() => detail && setOpen((v) => !v)}
      style={styles.toolsWrap}
      accessibilityLabel="Toggle tool details"
      testID="chat-tools"
    >
      <View style={styles.tools}>
        <Wrench size={13} color={colors.muted} />
        <Text style={styles.toolsText} numberOfLines={1}>
          {toolsLabel(row.names, row.count)}
        </Text>
        {detail ? <ChevronDown size={12} color={colors.muted} /> : null}
      </View>
      {open ? (
        <View style={styles.toolDetails}>
          {row.calls.map((call, i) => {
            const file = toolPath(call.args);
            const git = gitDiffTarget(call.args);
            return (
              <View key={`${call.name}-${i}`} style={styles.toolCall}>
                <View style={styles.toolCallHead}>
                  <Text style={styles.toolName} numberOfLines={1}>
                    {call.name || 'tool'}
                  </Text>
                  {git.isDiff && onShowDiff ? (
                    <Pressable
                      onPress={(e) => {
                        // The row itself toggles; opening the diff must not collapse it.
                        e.stopPropagation();
                        onShowDiff(git.path);
                      }}
                      hitSlop={8}
                      style={styles.toolOpen}
                      accessibilityLabel={git.path ? `Show the diff of ${git.path}` : 'Show the diff'}
                      testID={`tool-diff-${i}`}
                    >
                      <GitBranch size={12} color={colors.accent} />
                      <Text style={styles.toolOpenText}>Показать</Text>
                    </Pressable>
                  ) : null}
                  {file ? (
                    <Pressable
                      onPress={(e) => {
                        // The row itself toggles; opening a file must not collapse it.
                        e.stopPropagation();
                        onOpenArtifact(file);
                      }}
                      hitSlop={8}
                      style={styles.toolOpen}
                      accessibilityLabel={`Open ${fileName(file)}`}
                      testID={`tool-open-${i}`}
                    >
                      <FileText size={12} color={colors.accent} />
                      <Text style={styles.toolOpenText}>Открыть</Text>
                    </Pressable>
                  ) : null}
                </View>
                {call.args ? (
                  <Text style={styles.toolCode} numberOfLines={6}>
                    {prettyArgs(call.args)}
                  </Text>
                ) : null}
                {row.results[i] ? (
                  <Text style={styles.toolResult} numberOfLines={8}>
                    {row.results[i]}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </Pressable>
  );
}

function prettyArgs(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const entries = Object.entries(parsed as Record<string, unknown>).map(([k, v]) => {
        const text = typeof v === 'string' ? v : JSON.stringify(v);
        return `${k}: ${text}`;
      });
      return entries.join('\n');
    }
  } catch {
    // not JSON — show as typed
  }
  return raw;
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  fill: { flex: 1 },
  hTitle: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  hSub: { fontSize: type.meta, color: colors.muted },
  hActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xxs },
  hIcon: { padding: 6, borderRadius: radii.pill },
  modelPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: 150,
    backgroundColor: colors.accentSoft,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xs,
    paddingVertical: 5,
  },
  modelPillText: { fontSize: 12, color: colors.accent, fontWeight: weight.semibold, flexShrink: 1 },
  banner: { backgroundColor: colors.warnSoft, padding: spacing.sm, paddingHorizontal: spacing.md },
  bannerText: { color: colors.warnText, fontSize: type.meta, lineHeight: 18 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.xs },
  list: { padding: spacing.md, gap: spacing.sm, flexGrow: 1 },
  emptyTitle: { fontSize: type.sub, fontWeight: weight.semibold, color: colors.text },
  emptyText: { fontSize: type.body, color: colors.muted, textAlign: 'center', lineHeight: 22 },
  userWrap: { alignItems: 'flex-end', gap: 2 },
  userBubble: {
    maxWidth: '85%',
    backgroundColor: colors.bubbleUser,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  failedBubble: { borderWidth: 1, borderColor: colors.danger },
  userText: { fontSize: type.body, color: colors.text, lineHeight: 22 },
  assistant: { gap: 2, paddingRight: spacing.lg },
  meta: { fontSize: 11, color: colors.muted },
  metaRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm },
  voiceChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    paddingVertical: 2,
    paddingHorizontal: spacing.sm,
  },
  voiceChipText: { fontSize: 11, color: colors.accent },
  notice: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    marginRight: spacing.lg,
  },
  noticeText: { fontSize: 12, color: colors.muted },
  failRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, maxWidth: '85%' },
  failText: { flexShrink: 1, fontSize: 12, color: colors.dangerText },
  toolsWrap: { alignSelf: 'flex-start', maxWidth: '92%', gap: 4 },
  tools: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    maxWidth: '100%',
  },
  toolsText: { fontSize: 12, color: colors.muted, flexShrink: 1 },
  toolDetails: {
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radii.sm,
    padding: spacing.xs,
    gap: spacing.xs,
  },
  toolCall: { gap: 2 },
  toolCallHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  toolName: { flex: 1, fontSize: 12, fontWeight: weight.semibold, color: colors.text },
  toolOpen: { flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 6, paddingVertical: 2 },
  toolOpenText: { fontSize: 11, color: colors.accent, fontWeight: weight.semibold },
  toolCode: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 11,
    color: colors.muted,
  },
  toolResult: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 11,
    color: colors.text,
    backgroundColor: colors.surfaceMuted,
    borderRadius: 6,
    padding: 6,
  },
  reasoning: {
    borderLeftWidth: 2,
    borderLeftColor: colors.border,
    paddingLeft: spacing.xs,
    marginBottom: 2,
    maxWidth: '95%',
  },
  reasoningHead: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  reasoningTitle: { fontSize: 12, color: colors.muted, fontWeight: weight.semibold },
  reasoningText: { fontSize: 12, color: colors.muted, lineHeight: 17, marginTop: 2 },
  workingBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  workingBarText: { flex: 1, fontSize: 11, color: colors.muted },
  modeChip: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 5,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceMuted,
  },
  modeChipText: { fontSize: 11, color: colors.text, fontWeight: weight.semibold },
  stopChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.xs,
    paddingVertical: 5,
    borderRadius: radii.pill,
    backgroundColor: colors.danger,
  },
  stopChipText: { fontSize: 11, color: colors.onDark, fontWeight: weight.semibold },
  workingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingVertical: spacing.xs },
  workingText: { fontSize: type.meta, color: colors.accent, fontWeight: weight.semibold },
  attachBar: { paddingHorizontal: spacing.sm, paddingTop: spacing.xs, gap: 6 },
  attachChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surface,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.xs,
    paddingVertical: 4,
  },
  thumb: { width: 32, height: 32, borderRadius: 6 },
  mediaImage: { width: 132, height: 132, borderRadius: radii.sm, backgroundColor: colors.surfaceMuted },
  voicePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    alignSelf: 'flex-start',
    minWidth: 168,
    maxWidth: '100%',
    backgroundColor: colors.surface,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: 5,
    paddingHorizontal: 6,
    marginTop: 2,
  },
  voiceBtn: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voiceBar: {
    flex: 1,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.surfaceMuted,
    overflow: 'hidden',
  },
  voiceBarFill: { height: 3, backgroundColor: colors.accent },
  voiceTime: { fontSize: 11, color: colors.muted, fontVariant: ['tabular-nums'], minWidth: 30, textAlign: 'right' },
  voiceCaption: { fontSize: type.meta, color: colors.muted, marginTop: 4 },
  attachName: { flex: 1, fontSize: type.meta, color: colors.text },
  attachMenu: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.xs,
  },
  attachOpt: {
    flex: 1,
    alignItems: 'center',
    gap: 4,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  attachOptText: { fontSize: type.meta, color: colors.text },
  attachLine: { fontSize: type.meta, color: colors.muted, marginTop: 2 },
  // Composer icons sit on the input's centre line: a 44-high box centred on itself, so the row's
  // flex-end alignment (needed for a growing multiline input) does not drop them to the bottom edge.
  clip: { width: 32, height: 44, alignItems: 'center', justifyContent: 'center' },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.xs,
    padding: spacing.sm,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  input: {
    flex: 1,
    maxHeight: 140,
    minHeight: 44,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: 10,
    fontSize: type.body,
    color: colors.text,
  },
  mic: { width: 40, height: 44, alignItems: 'center', justifyContent: 'center' },
  micLive: { backgroundColor: colors.danger, borderRadius: 22, width: 40, height: 44, alignItems: 'center' },
  // «Разговор» entry: a quiet pill above the composer — one tap and the screen stops mattering.
  convStart: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    marginHorizontal: spacing.sm,
    marginBottom: spacing.xs,
    minHeight: 40,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentSoft,
  },
  convStartText: { fontSize: type.meta, color: colors.accent, fontWeight: weight.semibold },
  send: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  readonly: {
    padding: spacing.md,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    gap: 4,
  },
  origin: {
    fontSize: 11,
    color: colors.muted,
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  readonlyText: { fontSize: type.meta, color: colors.muted },
  cmd: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: type.meta,
    color: colors.text,
    backgroundColor: colors.surfaceMuted,
    padding: spacing.xs,
    borderRadius: radii.sm,
  },
});
