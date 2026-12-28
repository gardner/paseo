import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, KeyboardAvoidingView, ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { AppearanceText as Text } from "@/appearance/text";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { Switch } from "@/components/ui/switch";
import { Modal } from "@/components/ui/modal";
import { isNative } from "@/constants/platform";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSpeechControls } from "../streaming-speech";
import { createLiveCall, type LiveCall, type Selection, type Snapshot } from "./call";
import { createMedia } from "./media";

interface Setup {
  serverId: string;
  agentId: string;
}
const usePanel = create<{ setup: Setup | null }>(() => ({ setup: null }));
const preference = "@paseo:live-voice/enhance";
export function openLivePanel(setup: Setup) {
  if (!usePanel.getState().setup) usePanel.setState({ setup });
}
export function LivePanel() {
  const setup = usePanel((state) => state.setup);
  return setup ? <CallPanel {...setup} /> : null;
}
function eligible(agent: Agent, primary: Agent) {
  return (
    !agent.archivedAt &&
    !agent.background &&
    agent.workspaceId === primary.workspaceId &&
    (primary.workspaceId || agent.cwd === primary.cwd)
  );
}
function label(agent: Selection) {
  return [agent.title, agent.provider, agent.id.slice(0, 8)].filter(Boolean).join(" · ");
}
interface AgentOptionProps {
  agent: Selection;
  selected: boolean;
  disabled: boolean;
  setIds: React.Dispatch<React.SetStateAction<string[]>>;
}
function AgentOption({ agent, selected, disabled, setIds }: AgentOptionProps) {
  const toggle = useCallback(
    (checked: boolean) => {
      setIds((current) =>
        checked ? [...current, agent.id] : current.filter((id) => id !== agent.id),
      );
    },
    [setIds, agent.id],
  );
  return (
    <View style={styles.row}>
      <Text style={styles.text}>{label(agent)}</Text>
      <Switch
        accessibilityLabel={label(agent)}
        value={selected}
        disabled={disabled}
        onValueChange={toggle}
      />
    </View>
  );
}
interface ReviewProps {
  pending: NonNullable<Snapshot["pending"]>;
  review: (request: NonNullable<Snapshot["pending"]>, text: string | null) => void;
}
function Review({ pending, review }: ReviewProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(pending.prompt);
  const approve = useCallback(() => review(pending, draft), [review, pending, draft]);
  const discard = useCallback(() => review(pending, null), [review, pending]);
  return (
    <>
      <Text style={styles.label}>{label(pending.target)}</Text>
      <Text style={styles.muted} selectable>
        {pending.target.cwd}
      </Text>
      {pending.action !== "cancel" && (
        <Field label={t("liveVoice.prompt")}>
          <FormTextInput
            multiline
            numberOfLines={5}
            resetKey={pending.id}
            initialValue={pending.prompt}
            onChangeText={setDraft}
            maxLength={6000}
          />
        </Field>
      )}
      <Button
        variant={pending.action === "cancel" ? "destructive" : "default"}
        disabled={pending.action !== "cancel" && !draft.trim()}
        onPress={approve}
      >
        {t(`liveVoice.${pending.action}`)}
      </Button>
      <Button variant="outline" onPress={discard}>
        {t("common.actions.dismiss")}
      </Button>
    </>
  );
}
function Captions({ state, choices }: { state: Snapshot; choices: Selection[] }) {
  return (
    <>
      {" "}
      {state.user ? (
        <Text style={styles.muted} numberOfLines={3}>
          {state.user}
        </Text>
      ) : null}
      {state.assistant ? (
        <Text style={styles.text} numberOfLines={4}>
          {state.assistant}
        </Text>
      ) : null}
      {state.message ? (
        <Text style={styles.label} selectable>
          {state.message}
        </Text>
      ) : null}
      {state.sources.length ? (
        <Text style={styles.muted} selectable>
          {state.sources
            .map(
              (s) =>
                (choices.find((agent) => agent.id === s.agentId)?.title ?? s.agentId.slice(0, 8)) +
                " #" +
                s.seq,
            )
            .join(", ")}
        </Text>
      ) : null}
    </>
  );
}
function CallPanel({ serverId, agentId }: Setup) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const [choices] = useState(() => {
    const agents = useSessionStore.getState().sessions[serverId]?.agents;
    const primary = agents?.get(agentId);
    if (!primary || !agents) return [];
    return [primary, ...Array.from(agents.values()).filter((agent) => agent.id !== agentId)]
      .filter((agent) => eligible(agent, primary))
      .map(({ id, title, provider, cwd, workspaceId }) => ({
        id,
        title,
        provider,
        cwd,
        workspaceId,
      }));
  });
  const [ids, setIds] = useState([agentId]);
  const [enhance, setEnhance] = useState<boolean | null>(null);
  const [state, setState] = useState<Snapshot | null>(null);
  const call = useRef<LiveCall | null>(null);

  const [notice, setNotice] = useState("");
  const pending = state?.pending;
  const active = state && state.phase !== "ended";
  const toggle = useCallback(
    (value: boolean) => {
      setEnhance(value);
      call.current?.setEnhance(value);
      void AsyncStorage.setItem(preference, String(value)).catch(() =>
        setNotice(t("liveVoice.preferenceError")),
      );
    },
    [t],
  );
  useEffect(() => {
    let mounted = true;
    void AsyncStorage.getItem(preference)
      .then((value) => {
        if (mounted) setEnhance(value !== "false");
        return undefined;
      })
      .catch(() => {
        if (mounted) {
          setNotice(t("liveVoice.preferenceError"));
          setEnhance(false);
        }
      });
    const subscription = AppState.addEventListener("change", (next) => {
      if (isNative && next === "background") call.current?.end();
    });
    return () => {
      mounted = false;
      subscription.remove();
      call.current?.end();
    };
  }, [t]);
  const close = useCallback(() => {
    call.current?.end();
    usePanel.setState({ setup: null });
  }, []);
  const start = useCallback(() => {
    if (!client || enhance === null || (call.current && call.current.snapshot().phase !== "ended"))
      return;
    const agents = choices.filter((agent) => ids.includes(agent.id));
    if (!agents.length) return;
    for (const speech of Object.values(useSpeechControls.getState())) {
      speech?.stop();
      speech?.disable();
    }

    const instance = createLiveCall({
      client,
      agents,
      enhance,
      media: createMedia,
      update: (next) => {
        if (call.current !== instance) return;

        setState(next);
      },
    });
    call.current = instance;
    setState(instance.snapshot());
    void instance.start();
  }, [choices, client, enhance, ids]);
  const mute = useCallback(() => call.current?.toggleMute(), []);
  const review = useCallback((request: NonNullable<Snapshot["pending"]>, text: string | null) => {
    void call.current?.review(request, text);
  }, []);

  return (
    <Modal visible onRequestClose={close} animationType="fade" transparent>
      <KeyboardAvoidingView style={styles.screen} behavior={isNative ? "padding" : undefined}>
        <View style={styles.card}>
          <View style={styles.row}>
            <Text style={styles.title}>GPT-Live</Text>
            <Text style={styles.muted}>{state ? t(`liveVoice.${state.phase}`) : null}</Text>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
            {!active && (
              <>
                <Text style={styles.text}>{t("liveVoice.disclosure")}</Text>
                <Text style={styles.label}>{t("liveVoice.select")}</Text>
                {choices.map((agent) => (
                  <AgentOption
                    key={agent.id}
                    agent={agent}
                    selected={ids.includes(agent.id)}
                    disabled={agent.id === agentId || (!ids.includes(agent.id) && ids.length >= 8)}
                    setIds={setIds}
                  />
                ))}
              </>
            )}
            <View style={styles.row}>
              <Text style={styles.text}>{t("liveVoice.enhance")}</Text>
              <Switch
                value={enhance}
                disabled={enhance === null || Boolean(pending) || state?.phase === "working"}
                onValueChange={toggle}
                accessibilityLabel={t("liveVoice.enhance")}
              />
            </View>
            {notice ? <Text style={styles.muted}>{notice}</Text> : null}
            {state && <Captions state={state} choices={choices} />}
            {pending && <Review key={pending.id} pending={pending} review={review} />}
          </ScrollView>
          <View style={styles.row}>
            {active ? (
              <Button variant="secondary" disabled={state.phase === "connecting"} onPress={mute}>
                {state.muted ? t("liveVoice.unmute") : t("liveVoice.mute")}
              </Button>
            ) : (
              <Button variant="secondary" onPress={close}>
                {t("common.actions.close")}
              </Button>
            )}
            {active ? (
              <Button variant="destructive" onPress={close}>
                {t("liveVoice.end")}
              </Button>
            ) : (
              <Button onPress={start} disabled={!client || !choices.length || enhance === null}>
                {t("liveVoice.start")}
              </Button>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
    padding: theme.spacing[4],
  },
  card: {
    width: "100%",
    maxWidth: 520,
    maxHeight: "90%",
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[4],
    gap: theme.spacing[4],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  body: { gap: theme.spacing[3] },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  title: { fontSize: theme.fontSize.xl, color: theme.colors.foreground, fontWeight: "600" },
  text: { flexShrink: 1, fontSize: theme.fontSize.base, color: theme.colors.foreground },
  label: { fontSize: theme.fontSize.base, fontWeight: "600", color: theme.colors.foreground },
  muted: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
