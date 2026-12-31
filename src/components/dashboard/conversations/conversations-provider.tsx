import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  useDashboardQuery,
  useDashboardTimeWindow,
} from "@/components/dashboard/shell/dashboard-query-provider";
import type { ConversationBackend } from "@/lib/ai/conversation-client/backend";
import {
  ConversationCache,
  conversationKeys,
} from "@/lib/ai/conversation-client/cache";
import {
  createDemoConversations,
  type DemoConversationOptions,
} from "@/lib/ai/conversation-client/demo-backend";
import {
  dashboardIdOf,
  isCovered,
  placeOf,
} from "@/lib/ai/conversation-client/place";
import { serverConversations } from "@/lib/ai/conversation-client/server-backend";
import type { PlaceChart } from "@/lib/ai/conversations";
import {
  type AskRefusal,
  type ConversationAction,
  type ConversationActionResult,
  type ConversationList,
  type ConversationPage,
  MAX_QUESTION_LENGTH,
} from "@/lib/ai/conversations";
import { canvasDashboardDetailQueryOptions } from "@/lib/custom-dashboards/client/api";
import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import type { RangePreset } from "@/lib/dashboard/query-state";
import { formatFilterDsl } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { usePathname, useRouter } from "@/lib/router";

export const isDemo = import.meta.env.VITE_DEMO_MODE === "1";
const POLL_MS = 5_000;

let demoOptions: DemoConversationOptions;
let demoBackend: ConversationBackend | undefined;
const backendOf = (options: DemoConversationOptions) => {
  if (!isDemo) return serverConversations;
  demoOptions = options;
  return (demoBackend ??= createDemoConversations(() => demoOptions));
};

export interface ConversationPanelState {
  /** Null is a new conversation. */
  id: string | null;
  collapsed: boolean;
  /** From before the page was loaded again, so it does not take the focus. */
  restored?: boolean;
}
export interface AskInput {
  id: string | null;
  question: string;
  page: ConversationPage;
  replaces?: number;
}
export interface AskProblem {
  id: string | null;
  question: string;
  reason: AskRefusal | "failed";
}

/** What the user chose for the next question instead of what is on the page. */
export interface QuestionChoice {
  /** The conversation it is for. */
  id: string | null;
  /** What the user looked at. It ends when that changes. */
  subject: string;
  /** Null is all sites. */
  siteId?: string | null;
  range?: RangePreset;
  withoutFilter?: boolean;
  withoutPlace?: boolean;
  at: number;
}

/** Whose dashboards can take cards of an answer. */
interface ConversationTeam {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

interface Conversations {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  isAdmin: boolean;
  backend: ConversationBackend;
  cache: ConversationCache;
  /** Without a connection, the answers in progress are read again and again. */
  connected: boolean;
  /** What the user looks at now. */
  page: ConversationPage;
  siteName: (siteId: string) => string | undefined;
  teams: readonly ConversationTeam[];
  hrefOf: (id: string | null) => string;
  panel: ConversationPanelState | null;
  setPanel: (panel: ConversationPanelState | null) => void;
  /** The conversation that the address names. Undefined on other pages. */
  opened: string | null | undefined;
  /** Shows the conversation in the panel after a link in it was followed. */
  takeAlong: () => void;
  choice: QuestionChoice | null;
  setChoice: (choice: QuestionChoice) => void;
  /** The new conversation of a question, until the page or the panel has gone
   * on to it. */
  begun: string | null;
  /** A question on its way to the server. */
  asking: AskInput | null;
  problem: AskProblem | null;
  clearProblem: () => void;
  /** What is open moves on to the new conversation when it was one. */
  ask: (input: AskInput) => Promise<void>;
  act: (
    id: string,
    action: ConversationAction,
  ) => Promise<ConversationActionResult>;
  /** Null deletes all of them. What shows a deleted one moves on. */
  remove: (id: string | null) => Promise<void>;
  /** Begins a conversation in the panel, or on its page when that is open. */
  begin: (question: string | null, chart?: PlaceChart) => void;
  /** Keeps the connection while a conversation is on the screen. */
  watch: () => () => void;
}

const ConversationsContext = createContext<Conversations | null>(null);

export function useConversations(): Conversations {
  const value = useContext(ConversationsContext);
  if (!value) throw new Error("ConversationsProvider is missing");
  return value;
}

export function useConversationList(enabled = true) {
  const { backend, cache, userId, connected } = useConversations();
  return useQuery({
    queryKey: conversationKeys.list(userId),
    queryFn: ({ signal }) => cache.readList(() => backend.list(signal)),
    enabled: enabled && typeof window !== "undefined",
    staleTime: 60_000,
    refetchInterval: ({ state }) =>
      !connected && state.data?.conversations.some(({ running }) => running)
        ? POLL_MS
        : false,
  });
}

export function useConversation(id: string | null) {
  const { backend, cache, userId, connected } = useConversations();
  return useQuery({
    queryKey: conversationKeys.detail(userId, id ?? ""),
    queryFn: ({ signal }) => cache.read(id!, () => backend.detail(id!, signal)),
    enabled: id !== null && typeof window !== "undefined",
    refetchInterval: ({ state }) =>
      !connected && state.data?.conversation.running ? POLL_MS : false,
  });
}

/** Changes when another conversation is shown, and not when the one on the
 * screen gets its id. */
export function useShownConversation(id: string | null): number {
  const { begun } = useConversations();
  const [shown, setShown] = useState({ id, key: 0 });
  if (shown.id !== id)
    setShown({
      id,
      key: shown.id === null && id === begun ? shown.key : shown.key + 1,
    });
  return shown.key;
}

/** Lasts as long as the tab, since some links load the page again. */
function usePanelState(userId: string) {
  const key = `insightflare-conversation-panel:${userId}`;
  const [panel, setValue] = useState<ConversationPanelState | null>(null);
  useEffect(() => {
    try {
      const saved = JSON.parse(
        sessionStorage.getItem(key) ?? "null",
      ) as ConversationPanelState | null;
      if (saved) setValue({ ...saved, restored: true });
    } catch {
      // Browser storage may be unavailable.
    }
  }, [key]);
  const setPanel = useCallback(
    (next: ConversationPanelState | null) => {
      const value = next && { id: next.id, collapsed: next.collapsed };
      setValue(value);
      try {
        sessionStorage.setItem(key, JSON.stringify(value));
      } catch {
        // Browser storage may be unavailable.
      }
    },
    [key],
  );
  return [panel, setPanel] as const;
}

export function ConversationsProvider({
  locale,
  messages,
  userId,
  isAdmin,
  siteId,
  siteNames,
  teams,
  children,
}: {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  isAdmin: boolean;
  siteId: string | null;
  siteNames: ReadonlyMap<string, string>;
  teams: readonly ConversationTeam[];
  children: ReactNode;
}) {
  const client = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const { from, to, timeZone } = useDashboardTimeWindow();
  const { filters } = useDashboardQuery();
  const siteName = useCallback((id: string) => siteNames.get(id), [siteNames]);
  const backend = backendOf({
    locale,
    messages,
    // Another project than the one on the page can be chosen.
    siteName: (id) =>
      siteName(id) ??
      client
        .getQueriesData<{ id: string; name: string }[]>({
          queryKey: ["custom-dashboard", "sites", userId],
        })
        .flatMap(([, sites]) => sites ?? [])
        .find((site) => site.id === id)?.name,
  });
  const cache = useMemo(
    () => new ConversationCache(client, userId),
    [client, userId],
  );
  const [panel, setPanel] = usePanelState(userId);
  const [asking, setAsking] = useState<AskInput | null>(null);
  const [begun, setBegun] = useState<string | null>(null);
  const [problem, setProblem] = useState<AskProblem | null>(null);
  const [choice, setChoice] = useState<QuestionChoice | null>(null);
  const [connected, setConnected] = useState(false);
  const [watching, setWatching] = useState(0);
  const search = useLiveSearchParams();
  // What the page itself has read of the dashboard.
  const dashboard = useQuery({
    ...canvasDashboardDetailQueryOptions(userId, dashboardIdOf(pathname) ?? ""),
    enabled: false,
  }).data?.dashboard;
  const place = useMemo(
    () =>
      placeOf(
        pathname,
        search,
        dashboard && {
          name: dashboard.name,
          cards: dashboard.config.cards.map(({ title }) => title),
        },
      ),
    [pathname, search, dashboard],
  );
  const page = useMemo<ConversationPage>(
    () => ({
      siteId,
      from,
      to,
      timeZone,
      filter: (siteId && formatFilterDsl(filters)) || null,
      place,
    }),
    [siteId, from, to, timeZone, filters, place],
  );

  // Shows what others have read, and reads nothing for itself.
  const list = useQuery<ConversationList>({
    queryKey: conversationKeys.list(userId),
    queryFn: ({ signal }) => cache.readList(() => backend.list(signal)),
    enabled: false,
  });
  const running = list.data?.conversations.filter((item) => item.running);
  const listening = watching > 0 || asking !== null || Boolean(running?.length);
  useEffect(() => {
    if (!listening) return;
    const stop = backend.listen({
      onEvent: (event) => cache.apply(event),
      onOpen: () => {
        setConnected(true);
        cache.refresh();
      },
      onClose: () => setConnected(false),
    });
    return () => {
      stop();
      setConnected(false);
    };
  }, [backend, cache, listening]);
  const watch = useCallback(() => {
    setWatching((count) => count + 1);
    return () => setWatching((count) => count - 1);
  }, []);

  const root = `/${locale}/app/conversations`;
  const opened =
    pathname === root || pathname === `${root}/`
      ? null
      : pathname.startsWith(`${root}/`)
        ? pathname.slice(root.length + 1).replace(/\/$/, "")
        : undefined;
  const hrefOf = useCallback(
    (id: string | null) =>
      id === null ? root : `${root}/${encodeURIComponent(id)}`,
    [root],
  );

  useEffect(() => setBegun(null), [opened, panel?.id]);

  // Leaving the page takes the conversation to the panel when there is more to
  // see of it.
  const followed = useRef(false);
  const takeAlong = useCallback(() => {
    followed.current = true;
  }, []);
  const latest = useRef({ opened, panel, running });
  useEffect(() => {
    const { opened: before, running: answers } = latest.current;
    latest.current = { opened, panel, running };
    if (opened !== undefined || before === undefined) return;
    const expanded = followed.current;
    followed.current = false;
    setPanel(
      before !== null && (expanded || answers?.some(({ id }) => id === before))
        ? { id: before, collapsed: !expanded }
        : null,
    );
  }, [opened, panel, running, setPanel]);

  // The address may follow later than the answer to the request.
  const toPage = useRef(false);
  // The search can ask while another question is still on its way.
  const lastRequest = useRef(0);
  const ask = useCallback(
    async (input: AskInput) => {
      const request = ++lastRequest.current;
      const isLast = () => request === lastRequest.current;
      const refuse = (reason: AskProblem["reason"]) => {
        if (isLast()) setProblem({ id, question, reason });
        else toast.error(messages.conversations.failed);
      };
      const { id, replaces, page } = input;
      const question = input.question.trim().slice(0, MAX_QUESTION_LENGTH);
      setAsking({ ...input, question });
      setProblem(null);
      const since = cache.deletions;
      try {
        const result = await (id === null
          ? backend.create({ question, page })
          : backend.act(id, {
              action: "ask",
              question,
              page,
              ...(replaces === undefined ? {} : { replaces }),
            }));
        if (result.ok) {
          const kept = cache.accept(result, { replaced: replaces, since });
          if (!kept || id !== null || !isLast()) return;
          const { opened, panel } = latest.current;
          const next = result.conversation.id;
          setChoice((now) => (now?.id === null ? { ...now, id: next } : now));
          if (opened === null || toPage.current) {
            setBegun(next);
            router.replace(hrefOf(next), { scroll: false });
          } else if (opened === undefined && panel?.id === null) {
            setBegun(next);
            setPanel({ ...panel, id: next });
          }
          return;
        }
        refuse(result.reason);
        // Someone else changed it, in another tab or on another device.
        if (id !== null)
          void client.invalidateQueries({
            queryKey: conversationKeys.detail(userId, id),
          });
      } catch {
        refuse("failed");
      } finally {
        if (isLast()) {
          setAsking(null);
          toPage.current = false;
        }
      }
    },
    [backend, cache, client, hrefOf, messages, router, setPanel, userId],
  );

  const remove = useCallback(
    async (id: string | null) => {
      await backend.remove(id);
      cache.apply({ type: "deleted", conversationId: id });
      const { opened, panel } = latest.current;
      const gone = (other: string | null | undefined) =>
        Boolean(other) && (id === null || other === id);
      if (gone(opened)) router.replace(hrefOf(null), { scroll: false });
      if (panel && gone(panel.id)) setPanel({ ...panel, id: null });
    },
    [backend, cache, hrefOf, router, setPanel],
  );

  const act = useCallback(
    async (id: string, action: ConversationAction) => {
      const since = cache.deletions;
      const result = await backend.act(id, action);
      cache.accept(result, { since, renamed: action.action === "rename" });
      return result;
    },
    [backend, cache],
  );

  const onPage = opened !== undefined;
  const begin = useCallback(
    (question: string | null, chart?: PlaceChart) => {
      // The panel would be below what is open, out of reach.
      toPage.current = !onPage && isCovered(search);
      if (onPage || toPage.current) router.push(hrefOf(null));
      else setPanel({ id: null, collapsed: false });
      setProblem(null);
      if (question)
        void ask({
          id: null,
          question,
          page: chart
            ? { ...page, place: { page: "overview", ...page.place, chart } }
            : page,
        });
    },
    [ask, hrefOf, onPage, page, router, search, setPanel],
  );
  const clearProblem = useCallback(() => setProblem(null), []);

  const value = useMemo<Conversations>(
    () => ({
      locale,
      messages,
      userId,
      isAdmin,
      backend,
      cache,
      connected,
      page,
      siteName,
      teams,
      hrefOf,
      panel,
      setPanel,
      opened,
      takeAlong,
      choice,
      setChoice,
      begun,
      asking,
      problem,
      clearProblem,
      ask,
      act,
      remove,
      begin,
      watch,
    }),
    [
      locale,
      messages,
      userId,
      isAdmin,
      backend,
      cache,
      connected,
      page,
      siteName,
      teams,
      hrefOf,
      panel,
      setPanel,
      opened,
      takeAlong,
      choice,
      begun,
      asking,
      problem,
      clearProblem,
      ask,
      act,
      remove,
      begin,
      watch,
    ],
  );
  return (
    <ConversationsContext.Provider value={value}>
      {children}
    </ConversationsContext.Provider>
  );
}
