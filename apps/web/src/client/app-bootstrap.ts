import type { SiteSettings } from "@narumitw/otter-contracts";
import type { LoginCredentials } from "./auth-screen.js";
import {
  ApiResponseError,
  api,
  type TripPayload,
  type TripSummary,
  type User,
} from "./client-support.js";
import { writeHistoryLocation } from "./workspace-history.js";

type AppConfig = SiteSettings & {
  devLoginCredentials: LoginCredentials | null;
};

type TripCollection = {
  archivedTrips?: TripSummary[];
  trips: TripSummary[];
};

export type AppBootstrap = {
  archivedTrips: TripSummary[];
  devLoginCredentials?: LoginCredentials;
  publicRegistrationEnabled?: boolean;
  readonlyShare: boolean;
  guestShare?: boolean;
  pendingShare?: string;
  selected: TripPayload | null;
  trips: TripSummary[];
  user: User | null;
};

export async function fetchAppBootstrap(
  pathname: string,
  search = "",
): Promise<AppBootstrap> {
  const shareToken = pathname.match(/^\/share\/([^/]+)$/)?.[1];
  if (shareToken) {
    const sharePath = `/api/share/${encodeURIComponent(shareToken)}`;
    let share: TripPayload | { mode: "signed-in-edit"; tripName: string };
    try {
      share = await api<
        TripPayload | { mode: "signed-in-edit"; tripName: string }
      >(sharePath);
    } catch (error) {
      if (!(error instanceof ApiResponseError) || error.status !== 404)
        throw error;
      // A revoked invite must not strand an already authenticated visitor.
      const me = await api<{ user: User | null }>("/api/me");
      if (!me.user) throw error;
      writeHistoryLocation("/", { replace: true });
      return fetchAppBootstrap("/");
    }
    if ("mode" in share && share.mode === "signed-in-edit") {
      const [config, me] = await Promise.all([
        api<AppConfig>("/api/config"),
        api<{ user: User | null }>("/api/me"),
      ]);
      if (me.user) {
        let joined: { tripId: string };
        try {
          joined = await api<{ tripId: string }>(`${sharePath}/join`, {
            method: "POST",
          });
        } catch (error) {
          if (!(error instanceof ApiResponseError) || error.status !== 404)
            throw error;
          writeHistoryLocation("/", { replace: true });
          return fetchAppBootstrap("/");
        }
        const destination = `/?trip=${encodeURIComponent(joined.tripId)}`;
        writeHistoryLocation(destination, { replace: true });
        return fetchAppBootstrap(
          "/",
          `?trip=${encodeURIComponent(joined.tripId)}`,
        );
      }
      return {
        archivedTrips: [],
        devLoginCredentials: config.devLoginCredentials ?? undefined,
        publicRegistrationEnabled: config.publicRegistrationEnabled,
        pendingShare: share.tripName,
        readonlyShare: false,
        selected: null,
        trips: [],
        user: null,
      };
    }
    const selected = share as TripPayload;
    const guestShare = selected.shareMode === "anyone-edit";
    return {
      archivedTrips: [],
      guestShare,
      readonlyShare: !guestShare,
      selected,
      trips: guestShare
        ? [
            {
              id: selected.trip.id,
              name: selected.trip.name,
              baseCurrency: selected.trip.baseCurrency,
              archivedAt: selected.trip.archivedAt,
              participantCount: selected.trip.participants.length,
              expenseCount: selected.trip.expenses.length,
            },
          ]
        : [],
      user: null,
    };
  }

  const [config, me] = await Promise.all([
    api<AppConfig>("/api/config"),
    api<{ user: User | null }>("/api/me"),
  ]);
  if (!me.user) {
    return {
      archivedTrips: [],
      devLoginCredentials: config.devLoginCredentials ?? undefined,
      publicRegistrationEnabled: config.publicRegistrationEnabled,
      readonlyShare: false,
      selected: null,
      trips: [],
      user: null,
    };
  }
  if (pathname === "/device") {
    return {
      archivedTrips: [],
      devLoginCredentials: config.devLoginCredentials ?? undefined,
      readonlyShare: false,
      selected: null,
      trips: [],
      user: me.user,
    };
  }

  const collection = await api<TripCollection>("/api/trips");
  const archivedTrips = collection.archivedTrips ?? [];
  const requestedTripId = new URLSearchParams(search).get("trip");
  const selectedSummary =
    [...collection.trips, ...archivedTrips].find(
      (trip) => trip.id === requestedTripId,
    ) ??
    collection.trips[0] ??
    archivedTrips[0];
  const selected = selectedSummary
    ? await api<TripPayload>(`/api/trips/${selectedSummary.id}`)
    : null;
  return {
    archivedTrips,
    devLoginCredentials: config.devLoginCredentials ?? undefined,
    readonlyShare: false,
    selected,
    trips: collection.trips,
    user: me.user,
  };
}
