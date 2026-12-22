/**
 * Server state for every screen (§9.2), through TanStack Query.
 *
 * Polling: the overview refreshes every 15 s and detail views every 30 s.
 * TanStack Query stops interval refetches while the document is hidden (it
 * listens to the Page Visibility API) and refetches on return.
 *
 * Pause/resume and acknowledge update the cache before the server answers and
 * roll back if it refuses.
 */
import { isTimeZone } from "@sentinel/core/channels";
import {
  channelSchema,
  channelTestResponseSchema,
  checkNowResponseSchema,
  dailyBarsSchema,
  deliverySchema,
  incidentDetailSchema,
  incidentSchema,
  latencySeriesSchema,
  listOf,
  monitorDetailSchema,
  monitorSchema,
  overviewSchema,
  pageOf,
  postIncidentUpdateResponseSchema,
  probeTestResultSchema,
  projectSchema,
  resultsResponseSchema,
  sessionSchema,
  statusPageSchema,
  userResponseSchema,
  type Incident,
  type IncidentDetail,
  type LatencyRange,
  type Monitor,
  type MonitorDetail,
  type Overview,
} from "@sentinel/contract";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { z } from "zod";
import { request } from "./client.js";

export const OVERVIEW_POLL_MS = 15_000;
export const DETAIL_POLL_MS = 30_000;

const noContent = z.undefined();

export const keys = {
  me: ["me"] as const,
  sessions: ["sessions"] as const,
  projects: ["projects"] as const,
  overview: ["overview"] as const,
  monitor: (id: string) => ["monitor", id] as const,
  latency: (id: string, range: LatencyRange) => ["monitor", id, "latency", range] as const,
  daily: (id: string) => ["monitor", id, "daily"] as const,
  results: (id: string) => ["monitor", id, "results"] as const,
  monitorIncidents: (id: string) => ["monitor", id, "incidents"] as const,
  incidents: (status: "open" | "resolved" | "all") => ["incidents", status] as const,
  incident: (id: string) => ["incident", id] as const,
  channels: ["channels"] as const,
  deliveries: (id: string) => ["channels", id, "deliveries"] as const,
  statusPages: ["status-pages"] as const,
};

// ─── Account ─────────────────────────────────────────────────────────────────

export function useMe() {
  return useQuery({
    queryKey: keys.me,
    queryFn: ({ signal }) => request("GET", "/auth/me", userResponseSchema, { signal }),
    select: (data) => data.user,
    retry: false,
    staleTime: 60_000,
  });
}

export function useSignIn(mode: "login" | "register") {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: { email: string; password: string }) => {
      const signedIn = await request(
        "POST",
        mode === "login" ? "/auth/login" : "/auth/register",
        userResponseSchema,
        { body },
      );
      if (mode === "login") return signedIn;
      // Accounts start in UTC; a new one takes this browser's zone. If that
      // fails the account still works, and Settings can change it.
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (timezone === signedIn.user.timezone || !isTimeZone(timezone)) return signedIn;
      try {
        return await request("PATCH", "/auth/me", userResponseSchema, { body: { timezone } });
      } catch {
        return signedIn;
      }
    },
    onSuccess: (data) => {
      client.clear();
      client.setQueryData(keys.me, data);
    },
  });
}

export function useSignOut() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => request("POST", "/auth/logout", noContent),
    onSettled: () => {
      client.clear();
    },
  });
}

export function useUpdateTimezone() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (timezone: string) =>
      request("PATCH", "/auth/me", userResponseSchema, { body: { timezone } }),
    onSuccess: (data) => {
      client.setQueryData(keys.me, data);
    },
  });
}

export function useChangePassword() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) =>
      request("POST", "/auth/password", noContent, { body }),
    // Every other session was signed out.
    onSuccess: () => client.invalidateQueries({ queryKey: keys.sessions }),
  });
}

export function useSessions() {
  return useQuery({
    queryKey: keys.sessions,
    queryFn: ({ signal }) => request("GET", "/auth/sessions", listOf(sessionSchema), { signal }),
    select: (data) => data.items,
  });
}

export function useRevokeSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request("DELETE", `/auth/sessions/${id}`, noContent),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.sessions }),
  });
}

// ─── Projects ────────────────────────────────────────────────────────────────

export function useProjects() {
  return useQuery({
    queryKey: keys.projects,
    queryFn: ({ signal }) => request("GET", "/projects", listOf(projectSchema), { signal }),
    select: (data) => data.items,
  });
}

export function useCreateProject() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; slug: string }) =>
      request("POST", "/projects", projectSchema, { body }),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.projects }),
  });
}

// ─── Monitors ────────────────────────────────────────────────────────────────

export function useOverview() {
  return useQuery({
    queryKey: keys.overview,
    queryFn: ({ signal }) => request("GET", "/overview", overviewSchema, { signal }),
    refetchInterval: OVERVIEW_POLL_MS,
  });
}

/** How many incidents are open, for the navigation: slower than the overview's own polling. */
export function useOpenIncidentCount(): number {
  const overview = useQuery({
    queryKey: keys.overview,
    queryFn: ({ signal }) => request("GET", "/overview", overviewSchema, { signal }),
    select: (data) => data.openIncidents.length,
    refetchInterval: DETAIL_POLL_MS,
  });
  return overview.data ?? 0;
}

/** One monitor's line of the overview: its last 24 hours in numbers. */
export function useMonitorOverview(id: string) {
  return useQuery({
    queryKey: keys.overview,
    queryFn: ({ signal }) => request("GET", "/overview", overviewSchema, { signal }),
    select: (data) => data.monitors.find((entry) => entry.monitor.id === id) ?? null,
    refetchInterval: DETAIL_POLL_MS,
  });
}

export function useMonitor(id: string) {
  return useQuery({
    queryKey: keys.monitor(id),
    queryFn: ({ signal }) => request("GET", `/monitors/${id}`, monitorDetailSchema, { signal }),
    refetchInterval: DETAIL_POLL_MS,
  });
}

export function useLatency(id: string, range: LatencyRange) {
  return useQuery({
    queryKey: keys.latency(id, range),
    queryFn: ({ signal }) =>
      request("GET", `/monitors/${id}/latency?range=${range}`, latencySeriesSchema, { signal }),
    refetchInterval: DETAIL_POLL_MS,
    placeholderData: keepPreviousData,
  });
}

export function useDailyBars(id: string) {
  return useQuery({
    queryKey: keys.daily(id),
    queryFn: ({ signal }) =>
      request("GET", `/monitors/${id}/daily?days=90`, dailyBarsSchema, { signal }),
    refetchInterval: DETAIL_POLL_MS,
  });
}

export function useRecentResults(id: string, limit = 25) {
  return useQuery({
    queryKey: keys.results(id),
    queryFn: ({ signal }) =>
      request("GET", `/monitors/${id}/results?limit=${String(limit)}`, resultsResponseSchema, {
        signal,
      }),
    select: (data) => data.results,
    refetchInterval: DETAIL_POLL_MS,
  });
}

export function useMonitorIncidents(id: string) {
  return useQuery({
    queryKey: keys.monitorIncidents(id),
    queryFn: ({ signal }) =>
      request("GET", `/monitors/${id}/incidents?limit=20`, pageOf(incidentSchema), { signal }),
    select: (data) => data.items,
    refetchInterval: DETAIL_POLL_MS,
  });
}

export function useCreateMonitor() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      request("POST", "/monitors", monitorDetailSchema, { body }),
    onSuccess: (monitor) => {
      client.setQueryData(keys.monitor(monitor.id), monitor);
      return client.invalidateQueries({ queryKey: keys.overview });
    },
  });
}

export function useUpdateMonitor(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      request("PATCH", `/monitors/${id}`, monitorDetailSchema, { body }),
    onSuccess: (monitor) => {
      client.setQueryData(keys.monitor(id), monitor);
      return client.invalidateQueries({ queryKey: keys.overview });
    },
  });
}

export function useDeleteMonitor(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => request("DELETE", `/monitors/${id}`, noContent),
    onSuccess: () => {
      client.removeQueries({ queryKey: keys.monitor(id) });
      return client.invalidateQueries({ queryKey: keys.overview });
    },
  });
}

export function useTestProbe() {
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      request("POST", "/monitors/test", probeTestResultSchema, { body }),
  });
}

export function useCheckNow(id: string) {
  return useMutation({
    mutationFn: () => request("POST", `/monitors/${id}/check-now`, checkNowResponseSchema),
  });
}

interface Snapshot {
  readonly key: QueryKey;
  readonly data: unknown;
}

/** Applies `change` to every cached copy, returning what to restore on failure. */
function patchCaches(client: QueryClient, updates: [QueryKey, (data: never) => unknown][]) {
  const snapshots: Snapshot[] = [];
  for (const [key, update] of updates) {
    const data = client.getQueryData(key);
    if (data === undefined) continue;
    snapshots.push({ key, data });
    client.setQueryData(key, update(data as never));
  }
  return snapshots;
}

function restore(client: QueryClient, snapshots: readonly Snapshot[] | undefined) {
  for (const snapshot of snapshots ?? []) client.setQueryData(snapshot.key, snapshot.data);
}

/** Optimistic pause (with an end time) or resume. */
export function usePauseMonitor(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (until: Date | null) =>
      until === null
        ? request("POST", `/monitors/${id}/resume`, monitorSchema)
        : request("POST", `/monitors/${id}/pause`, monitorSchema, { body: { until } }),
    onMutate: async (until) => {
      await Promise.all([
        client.cancelQueries({ queryKey: keys.monitor(id), exact: true }),
        client.cancelQueries({ queryKey: keys.overview }),
      ]);
      const status: Monitor["status"] = until === null ? "UP" : "PAUSED";
      const apply = <T extends Monitor>(monitor: T): T => ({
        ...monitor,
        status,
        pausedUntil: until,
      });
      return patchCaches(client, [
        [keys.monitor(id), (detail: MonitorDetail) => apply(detail)],
        [
          keys.overview,
          (overview: Overview) => ({
            ...overview,
            monitors: overview.monitors.map((entry) =>
              entry.monitor.id === id ? { ...entry, monitor: apply(entry.monitor) } : entry,
            ),
          }),
        ],
      ]);
    },
    onError: (_error, _until, snapshots) => {
      restore(client, snapshots);
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: keys.monitor(id), exact: true }),
        client.invalidateQueries({ queryKey: keys.overview }),
      ]),
  });
}

// ─── Incidents ───────────────────────────────────────────────────────────────

export function useIncidents(status: "open" | "resolved" | "all") {
  return useInfiniteQuery({
    queryKey: keys.incidents(status),
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams({ limit: "25" });
      if (status !== "all") params.set("status", status);
      if (pageParam !== null) params.set("cursor", pageParam);
      return request("GET", `/incidents?${params.toString()}`, pageOf(incidentSchema), {
        signal,
      });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    refetchInterval: DETAIL_POLL_MS,
  });
}

export function useIncident(id: string) {
  return useQuery({
    queryKey: keys.incident(id),
    queryFn: ({ signal }) => request("GET", `/incidents/${id}`, incidentDetailSchema, { signal }),
    refetchInterval: DETAIL_POLL_MS,
  });
}

/** Optimistic acknowledgement: escalation reminders stop (§6.2). */
export function useAcknowledge(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => request("POST", `/incidents/${id}/acknowledge`, incidentSchema),
    onMutate: async () => {
      await Promise.all([
        client.cancelQueries({ queryKey: keys.incident(id) }),
        client.cancelQueries({ queryKey: keys.overview }),
      ]);
      const now = new Date();
      const apply = (incident: Incident): Incident =>
        incident.id === id
          ? { ...incident, acknowledgedAt: incident.acknowledgedAt ?? now }
          : incident;
      return patchCaches(client, [
        [
          keys.incident(id),
          (detail: IncidentDetail) => ({ ...detail, incident: apply(detail.incident) }),
        ],
        [
          keys.overview,
          (overview: Overview) => ({
            ...overview,
            openIncidents: overview.openIncidents.map((entry) => ({
              ...entry,
              incident: apply(entry.incident),
            })),
          }),
        ],
      ]);
    },
    onError: (_error, _variables, snapshots) => {
      restore(client, snapshots);
    },
    onSettled: () => invalidateIncident(client, id),
  });
}

function invalidateIncident(client: QueryClient, id: string) {
  return Promise.all([
    client.invalidateQueries({ queryKey: keys.incident(id) }),
    client.invalidateQueries({ queryKey: ["incidents"] }),
    client.invalidateQueries({ queryKey: keys.overview }),
  ]);
}

export function usePostIncidentUpdate(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { status: string; message: string }) =>
      request("POST", `/incidents/${id}/updates`, postIncidentUpdateResponseSchema, { body }),
    onSuccess: () => invalidateIncident(client, id),
  });
}

export function useResolveIncident(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (message: string) =>
      request("POST", `/incidents/${id}/resolve`, incidentSchema, {
        body: message.trim() === "" ? {} : { message: message.trim() },
      }),
    onSuccess: () => invalidateIncident(client, id),
  });
}

// ─── Channels ────────────────────────────────────────────────────────────────

export function useChannels() {
  return useQuery({
    queryKey: keys.channels,
    queryFn: ({ signal }) => request("GET", "/channels", listOf(channelSchema), { signal }),
    select: (data) => data.items,
  });
}

export function useDeliveries(channelId: string) {
  return useQuery({
    queryKey: keys.deliveries(channelId),
    queryFn: ({ signal }) =>
      request("GET", `/channels/${channelId}/deliveries?limit=20`, pageOf(deliverySchema), {
        signal,
      }),
    select: (data) => data.items,
    refetchInterval: DETAIL_POLL_MS,
  });
}

export function useSaveChannel(id: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      id === null
        ? request("POST", "/channels", channelSchema, { body })
        : request("PATCH", `/channels/${id}`, channelSchema, { body }),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.channels }),
  });
}

export function useDeleteChannel() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request("DELETE", `/channels/${id}`, noContent),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.channels }),
  });
}

export function useTestChannel() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request("POST", `/channels/${id}/test`, channelTestResponseSchema),
    onSuccess: (_data, id) =>
      Promise.all([
        client.invalidateQueries({ queryKey: keys.channels, exact: true }),
        client.invalidateQueries({ queryKey: keys.deliveries(id) }),
      ]),
  });
}

// ─── Status pages ────────────────────────────────────────────────────────────

export function useStatusPages() {
  return useQuery({
    queryKey: keys.statusPages,
    queryFn: ({ signal }) => request("GET", "/status-pages", listOf(statusPageSchema), { signal }),
    select: (data) => data.items,
  });
}

export function useSaveStatusPage(id: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      id === null
        ? request("POST", "/status-pages", statusPageSchema, { body })
        : request("PATCH", `/status-pages/${id}`, statusPageSchema, { body }),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.statusPages }),
  });
}

export function useDeleteStatusPage() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request("DELETE", `/status-pages/${id}`, noContent),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.statusPages }),
  });
}
