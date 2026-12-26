import { useState, useEffect, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
    Activity,
    Eye,
    MousePointer2,
    X,
    Clock,
    Globe,
    Smartphone,
    Monitor,
    Shield,
    Link as LinkIcon,
    ExternalLink,
    Search,
    SlidersHorizontal,
    RotateCcw,
    Bot,
    Building2,
    MapPin
} from "lucide-react";
import { gql } from "@apollo/client";
import { useQuery, useSubscription } from "@apollo/client/react";
import { cn } from "@/lib/utils";

// Full session data — fetched periodically for detail panel richness & filtering
const GET_LIVE_SESSIONS = gql`
  query GetLiveSessions($siteId: String!) {
    getLiveSessions(siteId: $siteId) {
      sessionId
      intentScore
      intentCategory
      pagesVisited
      lastActivityAt
      isActive
      startedAt
      totalTimeSpent
      totalPageViews
      referrer
      userAgent
      organizationName
      geo {
        country
        city
        region
        lat
        lng
        accuracy
        source
      }
      deviceType
      browser
      os
      deviceFingerprint {
        renderer
        hardwareConcurrency
        deviceMemory
      }
      flags {
        isMobile
        isVPN
        isProxy
        isDataCenter
      }
    }
  }
`;

// Real-time subscription for score/page updates
const LIVE_SESSION_SUBSCRIPTION = gql`
  subscription LiveSessionUpdate($siteId: String!) {
    liveSessionUpdate(siteId: $siteId) {
      sessionId
      eventType
      intentScore
      lastActivity
      currentPage
    }
  }
`;

type TimeWindow = "all" | "5m" | "1h" | "24h" | "7d" | "30d";
type SortOption = "recent" | "intent" | "views" | "duration";

const TIME_WINDOW_MS: Record<Exclude<TimeWindow, "all">, number> = {
    "5m": 5 * 60 * 1000,
    "1h": 60 * 60 * 1000,
    "24h": 24 * 60 * 60 * 1000,
    "7d": 7 * 24 * 60 * 60 * 1000,
    "30d": 30 * 24 * 60 * 60 * 1000,
};

function getTimestamp(value: any): number {
    if (!value) return 0;
    if (typeof value === "number") return value;
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? 0 : parsed;
}

function isBotSession(session: any): boolean {
    if (String(session?.deviceType || "").toLowerCase() === "bot") return true;
    if (String(session?.browser || "").toLowerCase() === "bot") return true;
    const ua = String(session?.userAgent || "");
    return /(bot|crawler|spider|slurp|ahrefs|headlesschrome|lighthouse)/i.test(ua);
}

function isRecentlyLive(session: any, nowMs: number): boolean {
    const lastMs = getTimestamp(session?.lastActivityAt);
    return lastMs > 0 && nowMs - lastMs <= 5 * 60 * 1000;
}

function countByField(sessions: any[], getter: (s: any) => string | undefined | null): Array<[string, number]> {
    const map = new Map<string, number>();
    sessions.forEach((s) => {
        const val = getter(s);
        if (!val) return;
        map.set(val, (map.get(val) || 0) + 1);
    });
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
}

export default function IntentStream({ siteId }: { siteId: string }) {
    const [selectedSession, setSelectedSession] = useState<any>(null);
    const [sessionMap, setSessionMap] = useState<Map<string, any>>(new Map());
    const [nowMs, setNowMs] = useState<number>(() => Date.now());

    // Filter state
    const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [categoryFilter, setCategoryFilter] = useState<string>("All");
    const [hideBots, setHideBots] = useState<boolean>(true);
    const [timeWindow, setTimeWindow] = useState<TimeWindow>("all");
    const [countryFilter, setCountryFilter] = useState<string>("All");
    const [cityFilter, setCityFilter] = useState<string>("All");
    const [deviceFilter, setDeviceFilter] = useState<string>("All");
    const [browserFilter, setBrowserFilter] = useState<string>("All");
    const [osFilter, setOsFilter] = useState<string>("All");
    const [orgFilter, setOrgFilter] = useState<string>("All");
    const [minScore, setMinScore] = useState<string>("");
    const [maxScore, setMaxScore] = useState<string>("");
    const [onlyGps, setOnlyGps] = useState<boolean>(false);
    const [onlyVpnProxy, setOnlyVpnProxy] = useState<boolean>(false);
    const [onlyWithPageViews, setOnlyWithPageViews] = useState<boolean>(false);
    const [sortBy, setSortBy] = useState<SortOption>("recent");

    const { data, loading } = useQuery(GET_LIVE_SESSIONS, {
        variables: { siteId },
        pollInterval: 10000,
        fetchPolicy: "network-only",
    });

    // Populate sessionMap from query result
    useEffect(() => {
        if ((data as any)?.getLiveSessions) {
            setSessionMap((prev) => {
                const next = new Map(prev);
                ((data as any).getLiveSessions as any[]).forEach((s: any) => {
                    next.set(s.sessionId, s);
                });
                return next;
            });
            setNowMs(Date.now());
        }
    }, [data]);

    // Real-time subscription: merge live score/page updates into session map
    useSubscription(LIVE_SESSION_SUBSCRIPTION, {
        variables: { siteId },
        onData: ({ data: subData }: { data: any }) => {
            const update = subData?.data?.liveSessionUpdate;
            if (!update) return;

            setSessionMap((prev) => {
                const next = new Map(prev);
                const existing = next.get(update.sessionId);
                const score = update.intentScore ?? existing?.intentScore ?? 0;
                const category = score >= 70 ? "Lead" : score >= 30 ? "Researcher" : "Bouncer";

                if (existing) {
                    const pages = existing.pagesVisited || [];
                    next.set(update.sessionId, {
                        ...existing,
                        intentScore: score,
                        intentCategory: category,
                        lastActivityAt: update.lastActivity,
                        isActive: true,
                        pagesVisited:
                            update.currentPage && !pages.includes(update.currentPage)
                                ? [...pages, update.currentPage]
                                : pages,
                    });
                } else {
                    next.set(update.sessionId, {
                        sessionId: update.sessionId,
                        intentScore: score,
                        intentCategory: category,
                        lastActivityAt: update.lastActivity,
                        isActive: true,
                        pagesVisited: update.currentPage ? [update.currentPage] : [],
                    });
                }
                return next;
            });
            setNowMs(Date.now());
        },
    });

    // Tick clock every 30s so "Live" badges and time-window filters stay accurate
    useEffect(() => {
        const interval = setInterval(() => setNowMs(Date.now()), 30000);
        return () => clearInterval(interval);
    }, []);

    // Reset city filter if country changes and selected city no longer exists
    useEffect(() => {
        if (countryFilter !== "All" && cityFilter !== "All") {
            const hasCity = Array.from(sessionMap.values()).some(
                (s) => s.geo?.country === countryFilter && s.geo?.city === cityFilter
            );
            if (!hasCity) setCityFilter("All");
        }
    }, [countryFilter, cityFilter, sessionMap]);

    const allSessions = useMemo(() => Array.from(sessionMap.values()), [sessionMap]);

    const botCount = useMemo(
        () => allSessions.filter((s) => isBotSession(s)).length,
        [allSessions]
    );

    const liveCount = useMemo(
        () => allSessions.filter((s) => isRecentlyLive(s, nowMs) && (!hideBots || !isBotSession(s))).length,
        [allSessions, nowMs, hideBots]
    );

    // Build dynamic filter options from actual session data
    const filterBase = useMemo(
        () => (hideBots ? allSessions.filter((s) => !isBotSession(s)) : allSessions),
        [allSessions, hideBots]
    );

    const countryOptions = useMemo(
        () => countByField(filterBase, (s) => s.geo?.country),
        [filterBase]
    );
    const cityOptions = useMemo(
        () =>
            countByField(
                countryFilter === "All"
                    ? filterBase
                    : filterBase.filter((s) => s.geo?.country === countryFilter),
                (s) => s.geo?.city
            ),
        [filterBase, countryFilter]
    );
    const deviceOptions = useMemo(
        () => countByField(allSessions, (s) => s.deviceType),
        [allSessions]
    );
    const browserOptions = useMemo(
        () => countByField(filterBase, (s) => s.browser),
        [filterBase]
    );
    const osOptions = useMemo(
        () => countByField(filterBase, (s) => s.os),
        [filterBase]
    );
    const orgOptions = useMemo(
        () => countByField(filterBase, (s) => s.organizationName),
        [filterBase]
    );

    // Category counts (computed with hideBots respected for immediate clarity)
    const categoryCounts = useMemo(() => {
        const counts = { All: filterBase.length, Lead: 0, Researcher: 0, Bouncer: 0 };
        filterBase.forEach((s) => {
            if (s.intentCategory === "Lead") counts.Lead++;
            else if (s.intentCategory === "Researcher") counts.Researcher++;
            else counts.Bouncer++;
        });
        return counts;
    }, [filterBase]);

    const filteredSessions = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        const min = minScore !== "" ? Number(minScore) : null;
        const max = maxScore !== "" ? Number(maxScore) : null;
        const windowMs = timeWindow !== "all" ? TIME_WINDOW_MS[timeWindow] : null;

        const filtered = allSessions.filter((s) => {
            if (hideBots && isBotSession(s)) return false;
            if (categoryFilter !== "All" && (s.intentCategory || "Bouncer") !== categoryFilter) return false;
            if (countryFilter !== "All" && (s.geo?.country || "") !== countryFilter) return false;
            if (cityFilter !== "All" && (s.geo?.city || "") !== cityFilter) return false;
            if (deviceFilter !== "All" && (s.deviceType || "") !== deviceFilter) return false;
            if (browserFilter !== "All" && (s.browser || "") !== browserFilter) return false;
            if (osFilter !== "All" && (s.os || "") !== osFilter) return false;
            if (orgFilter !== "All" && (s.organizationName || "") !== orgFilter) return false;

            const score = typeof s.intentScore === "number" ? s.intentScore : 0;
            if (min !== null && !Number.isNaN(min) && score < min) return false;
            if (max !== null && !Number.isNaN(max) && score > max) return false;

            if (onlyGps && s.geo?.source !== "gps") return false;
            if (onlyVpnProxy && !s.flags?.isVPN && !s.flags?.isProxy) return false;
            if (onlyWithPageViews && (s.totalPageViews || 0) <= 0 && (s.pagesVisited?.length || 0) === 0) return false;

            if (windowMs !== null) {
                const lastMs = getTimestamp(s.lastActivityAt);
                if (!lastMs || nowMs - lastMs > windowMs) return false;
            }

            if (q) {
                const haystack = [
                    s.sessionId,
                    s.organizationName,
                    s.geo?.city,
                    s.geo?.region,
                    s.geo?.country,
                    s.browser,
                    s.os,
                    s.deviceType,
                    s.referrer,
                    ...(s.pagesVisited || []),
                ]
                    .filter(Boolean)
                    .join(" ")
                    .toLowerCase();
                if (!haystack.includes(q)) return false;
            }

            return true;
        });

        filtered.sort((a, b) => {
            switch (sortBy) {
                case "intent":
                    return (b.intentScore || 0) - (a.intentScore || 0);
                case "views":
                    return (b.totalPageViews || 0) - (a.totalPageViews || 0);
                case "duration":
                    return (b.totalTimeSpent || 0) - (a.totalTimeSpent || 0);
                case "recent":
                default:
                    return getTimestamp(b.lastActivityAt) - getTimestamp(a.lastActivityAt);
            }
        });

        return filtered;
    }, [
        allSessions,
        hideBots,
        categoryFilter,
        countryFilter,
        cityFilter,
        deviceFilter,
        browserFilter,
        osFilter,
        orgFilter,
        minScore,
        maxScore,
        onlyGps,
        onlyVpnProxy,
        onlyWithPageViews,
        timeWindow,
        searchQuery,
        sortBy,
        nowMs,
    ]);

    const activeAdvancedFilterCount = [
        timeWindow !== "all",
        countryFilter !== "All",
        cityFilter !== "All",
        deviceFilter !== "All",
        browserFilter !== "All",
        osFilter !== "All",
        orgFilter !== "All",
        minScore !== "",
        maxScore !== "",
        onlyGps,
        onlyVpnProxy,
        onlyWithPageViews,
        sortBy !== "recent",
    ].filter(Boolean).length;

    const hasAnyCustomFilter =
        activeAdvancedFilterCount > 0 ||
        searchQuery.trim() !== "" ||
        categoryFilter !== "All" ||
        !hideBots;

    const resetFilters = () => {
        setSearchQuery("");
        setCategoryFilter("All");
        setHideBots(true);
        setTimeWindow("all");
        setCountryFilter("All");
        setCityFilter("All");
        setDeviceFilter("All");
        setBrowserFilter("All");
        setOsFilter("All");
        setOrgFilter("All");
        setMinScore("");
        setMaxScore("");
        setOnlyGps(false);
        setOnlyVpnProxy(false);
        setOnlyWithPageViews(false);
        setSortBy("recent");
    };

    const applyScorePreset = (min: string, max: string) => {
        setMinScore(min);
        setMaxScore(max);
    };

    return (
        <div className="relative min-h-[600px]">
            <div className="space-y-4">
                {/* Header */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl bg-card border shadow-sm">
                    <div>
                        <h2 className="text-xl font-bold flex items-center gap-2">
                            <Activity className="w-5 h-5 text-primary" />
                            Intent Stream
                        </h2>
                        <p className="text-muted-foreground text-sm">
                            Showing <span className="font-semibold text-foreground">{filteredSessions.length}</span> of{" "}
                            <span className="font-semibold text-foreground">{allSessions.length}</span> sessions
                            {hideBots && botCount > 0 && (
                                <span className="ml-1 text-xs">({botCount} bots hidden)</span>
                            )}
                        </p>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                        <div className="flex items-center gap-2 px-3 py-1 bg-primary/10 rounded-full text-primary text-sm font-medium">
                            <span className="relative flex h-2 w-2">
                                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75"></span>
                                <span className="relative inline-flex rounded-full h-2 w-2 bg-primary"></span>
                            </span>
                            {liveCount} Live (5m)
                        </div>
                    </div>
                </div>

                {/* Primary Filter Bar */}
                <div className="p-4 rounded-xl bg-card border shadow-sm space-y-3">
                    <div className="flex flex-col lg:flex-row gap-3 lg:items-center justify-between">
                        {/* Search */}
                        <div className="relative flex-1 min-w-[220px]">
                            <Search className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                            <input
                                type="text"
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                placeholder="Search session ID, URL, city, org, browser, referrer..."
                                className="w-full pl-9 pr-8 py-2 text-sm rounded-lg border bg-background outline-none focus:ring-2 focus:ring-primary/40"
                            />
                            {searchQuery && (
                                <button
                                    onClick={() => setSearchQuery("")}
                                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                                    title="Clear search"
                                >
                                    <X className="w-3.5 h-3.5" />
                                </button>
                            )}
                        </div>

                        {/* Intent Category Pills */}
                        <div className="flex items-center gap-1.5 flex-wrap">
                            {(["All", "Lead", "Researcher", "Bouncer"] as const).map((cat) => (
                                <button
                                    key={cat}
                                    onClick={() => setCategoryFilter(cat)}
                                    className={cn(
                                        "px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors",
                                        categoryFilter === cat
                                            ? "bg-primary text-primary-foreground border-primary"
                                            : "bg-background hover:bg-muted text-muted-foreground border-border"
                                    )}
                                >
                                    {cat} ({categoryCounts[cat]})
                                </button>
                            ))}
                        </div>

                        {/* Bot Toggle + Advanced Filters Toggle + Reset */}
                        <div className="flex items-center gap-2 flex-wrap">
                            <button
                                onClick={() => setHideBots((prev) => !prev)}
                                className={cn(
                                    "px-3 py-1.5 rounded-lg text-xs font-medium border flex items-center gap-1.5 transition-colors",
                                    hideBots
                                        ? "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30"
                                        : "bg-background hover:bg-muted text-muted-foreground border-border"
                                )}
                                title="Toggle bot/crawler sessions"
                            >
                                <Bot className="w-3.5 h-3.5" />
                                {hideBots ? `Bots Hidden (${botCount})` : `Showing Bots (${botCount})`}
                            </button>

                            <button
                                onClick={() => setShowAdvancedFilters((prev) => !prev)}
                                className={cn(
                                    "px-3 py-1.5 rounded-lg text-xs font-medium border flex items-center gap-1.5 transition-colors",
                                    showAdvancedFilters || activeAdvancedFilterCount > 0
                                        ? "bg-primary/10 text-primary border-primary/30"
                                        : "bg-background hover:bg-muted text-foreground border-border"
                                )}
                            >
                                <SlidersHorizontal className="w-3.5 h-3.5" />
                                Filters
                                {activeAdvancedFilterCount > 0 && (
                                    <span className="ml-0.5 px-1.5 py-0.5 rounded-full bg-primary text-primary-foreground text-[10px] leading-none">
                                        {activeAdvancedFilterCount}
                                    </span>
                                )}
                            </button>

                            {hasAnyCustomFilter && (
                                <button
                                    onClick={resetFilters}
                                    className="px-2.5 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted border border-transparent flex items-center gap-1"
                                    title="Reset all filters"
                                >
                                    <RotateCcw className="w-3.5 h-3.5" />
                                    Reset
                                </button>
                            )}
                        </div>
                    </div>

                    {/* Collapsible Advanced Filters */}
                    <AnimatePresence initial={false}>
                        {showAdvancedFilters && (
                            <motion.div
                                initial={{ opacity: 0, height: 0 }}
                                animate={{ opacity: 1, height: "auto" }}
                                exit={{ opacity: 0, height: 0 }}
                                transition={{ duration: 0.2 }}
                                className="overflow-hidden"
                            >
                                <div className="pt-3 border-t space-y-4">
                                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                                        <FilterSelect
                                            label="Time Window"
                                            value={timeWindow}
                                            onChange={(v) => setTimeWindow(v as TimeWindow)}
                                            options={[
                                                ["all", "All Time"],
                                                ["5m", "Live (Last 5m)"],
                                                ["1h", "Last 1 Hour"],
                                                ["24h", "Last 24 Hours"],
                                                ["7d", "Last 7 Days"],
                                                ["30d", "Last 30 Days"],
                                            ]}
                                        />

                                        <FilterSelect
                                            label="Country"
                                            value={countryFilter}
                                            onChange={setCountryFilter}
                                            options={[
                                                ["All", "All Countries"],
                                                ...countryOptions.map(([val, cnt]) => [val, `${val} (${cnt})`] as [string, string]),
                                            ]}
                                        />

                                        <FilterSelect
                                            label="City"
                                            value={cityFilter}
                                            onChange={setCityFilter}
                                            options={[
                                                ["All", "All Cities"],
                                                ...cityOptions.map(([val, cnt]) => [val, `${val} (${cnt})`] as [string, string]),
                                            ]}
                                        />

                                        <FilterSelect
                                            label="Organization"
                                            value={orgFilter}
                                            onChange={setOrgFilter}
                                            options={[
                                                ["All", "All Organizations"],
                                                ...orgOptions.map(([val, cnt]) => [val, `${val} (${cnt})`] as [string, string]),
                                            ]}
                                        />

                                        <FilterSelect
                                            label="Device Type"
                                            value={deviceFilter}
                                            onChange={(v) => {
                                                setDeviceFilter(v);
                                                if (v === "Bot") setHideBots(false);
                                            }}
                                            options={[
                                                ["All", "All Devices"],
                                                ...deviceOptions.map(([val, cnt]) => [val, `${val} (${cnt})`] as [string, string]),
                                            ]}
                                        />

                                        <FilterSelect
                                            label="Browser"
                                            value={browserFilter}
                                            onChange={setBrowserFilter}
                                            options={[
                                                ["All", "All Browsers"],
                                                ...browserOptions.map(([val, cnt]) => [val, `${val} (${cnt})`] as [string, string]),
                                            ]}
                                        />

                                        <FilterSelect
                                            label="Operating System"
                                            value={osFilter}
                                            onChange={setOsFilter}
                                            options={[
                                                ["All", "All OS"],
                                                ...osOptions.map(([val, cnt]) => [val, `${val} (${cnt})`] as [string, string]),
                                            ]}
                                        />

                                        <FilterSelect
                                            label="Sort By"
                                            value={sortBy}
                                            onChange={(v) => setSortBy(v as SortOption)}
                                            options={[
                                                ["recent", "Most Recent"],
                                                ["intent", "Highest Intent Score"],
                                                ["views", "Most Page Views"],
                                                ["duration", "Longest Duration"],
                                            ]}
                                        />
                                    </div>

                                    {/* Score Range + Signal Toggles */}
                                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-2 border-t border-border/50">
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <span className="text-xs font-medium text-muted-foreground">Intent Score:</span>
                                            <input
                                                type="number"
                                                min={0}
                                                max={100}
                                                value={minScore}
                                                onChange={(e) => setMinScore(e.target.value)}
                                                placeholder="Min"
                                                className="w-16 px-2 py-1 text-xs rounded-md border bg-background outline-none focus:ring-2 focus:ring-primary/40"
                                            />
                                            <span className="text-xs text-muted-foreground">to</span>
                                            <input
                                                type="number"
                                                min={0}
                                                max={100}
                                                value={maxScore}
                                                onChange={(e) => setMaxScore(e.target.value)}
                                                placeholder="Max"
                                                className="w-16 px-2 py-1 text-xs rounded-md border bg-background outline-none focus:ring-2 focus:ring-primary/40"
                                            />
                                            <div className="flex items-center gap-1 ml-1">
                                                {[
                                                    { label: "Any", min: "", max: "" },
                                                    { label: "70+", min: "70", max: "" },
                                                    { label: "30–69", min: "30", max: "69" },
                                                    { label: "0–29", min: "0", max: "29" },
                                                ].map((p) => (
                                                    <button
                                                        key={p.label}
                                                        onClick={() => applyScorePreset(p.min, p.max)}
                                                        className={cn(
                                                            "px-2 py-1 rounded text-[11px] border transition-colors",
                                                            minScore === p.min && maxScore === p.max
                                                                ? "bg-primary/10 text-primary border-primary/30 font-medium"
                                                                : "bg-background hover:bg-muted text-muted-foreground border-border"
                                                        )}
                                                    >
                                                        {p.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>

                                        <div className="flex items-center gap-2 flex-wrap">
                                            <ToggleChip
                                                active={onlyWithPageViews}
                                                onClick={() => setOnlyWithPageViews((v) => !v)}
                                                label="With Page Views"
                                            />
                                            <ToggleChip
                                                active={onlyGps}
                                                onClick={() => setOnlyGps((v) => !v)}
                                                label="GPS Verified"
                                            />
                                            <ToggleChip
                                                active={onlyVpnProxy}
                                                onClick={() => setOnlyVpnProxy((v) => !v)}
                                                label="VPN / Proxy"
                                            />
                                        </div>
                                    </div>
                                </div>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>

                {/* Sessions Grid */}
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    <AnimatePresence mode="popLayout">
                        {filteredSessions.map((session: any) => (
                            <SessionCard
                                key={session.sessionId}
                                session={session}
                                isLive={isRecentlyLive(session, nowMs)}
                                onClick={() => setSelectedSession(session)}
                            />
                        ))}
                    </AnimatePresence>
                </div>

                {filteredSessions.length === 0 && !loading && (
                    <div className="flex flex-col items-center justify-center py-20 text-muted-foreground border-2 border-dashed rounded-xl gap-2">
                        <Eye className="w-12 h-12 opacity-20" />
                        <p className="text-lg font-medium">
                            {allSessions.length === 0
                                ? "Waiting for visitor traffic..."
                                : "No sessions match the current filters."}
                        </p>
                        {allSessions.length > 0 && hasAnyCustomFilter && (
                            <button
                                onClick={resetFilters}
                                className="mt-2 px-4 py-1.5 text-sm rounded-lg border bg-background hover:bg-muted text-foreground"
                            >
                                Reset Filters
                            </button>
                        )}
                    </div>
                )}
            </div>

            {/* Detail View Overlay */}
            <AnimatePresence>
                {selectedSession && (
                    <>
                        <motion.div
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 0.5 }}
                            exit={{ opacity: 0 }}
                            onClick={() => setSelectedSession(null)}
                            className="fixed inset-0 bg-black z-40"
                        />
                        <motion.div
                            initial={{ x: "100%" }}
                            animate={{ x: 0 }}
                            exit={{ x: "100%" }}
                            transition={{ type: "spring", damping: 25, stiffness: 200 }}
                            className="fixed top-0 right-0 h-full w-full md:w-[500px] bg-background border-l shadow-2xl z-50 overflow-y-auto"
                        >
                            <SessionDetailPanel
                                session={selectedSession}
                                isLive={isRecentlyLive(selectedSession, nowMs)}
                                onClose={() => setSelectedSession(null)}
                            />
                        </motion.div>
                    </>
                )}
            </AnimatePresence>
        </div>
    );
}

function FilterSelect({
    label,
    value,
    onChange,
    options,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    options: Array<[string, string]>;
}) {
    return (
        <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">
                {label}
            </span>
            <select
                value={value}
                onChange={(e) => onChange(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border bg-background outline-none focus:ring-2 focus:ring-primary/40 cursor-pointer"
            >
                {options.map(([val, text]) => (
                    <option key={val} value={val}>
                        {text}
                    </option>
                ))}
            </select>
        </label>
    );
}

function ToggleChip({
    active,
    onClick,
    label,
}: {
    active: boolean;
    onClick: () => void;
    label: string;
}) {
    return (
        <button
            onClick={onClick}
            className={cn(
                "px-2.5 py-1 rounded-full text-xs font-medium border transition-colors",
                active
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-background hover:bg-muted text-muted-foreground border-border"
            )}
        >
            {label}
        </button>
    );
}

function SessionCard({
    session,
    isLive,
    onClick,
}: {
    session: any;
    isLive: boolean;
    onClick: () => void;
}) {
    const getScoreColor = (score: number) => {
        if (score >= 70) return "text-emerald-500";
        if (score >= 30) return "text-amber-500";
        return "text-muted-foreground";
    };

    const getScoreBg = (score: number) => {
        if (score >= 70) return "bg-emerald-500/10 border-emerald-500/20";
        if (score >= 30) return "bg-amber-500/10 border-amber-500/20";
        return "bg-muted/40 border-border";
    };

    const pages = session.pagesVisited || [];
    const lastPage = pages[pages.length - 1] || "Land";
    const isBot = isBotSession(session);
    const locationText = session.geo?.city
        ? `${session.geo.city}${session.geo.region ? ", " + session.geo.region : ""}${session.geo.country ? ", " + session.geo.country : ""}`
        : session.geo?.country || "Unknown Location";

    return (
        <motion.div
            layoutId={session.sessionId}
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            onClick={onClick}
            className={cn(
                "group relative bg-card hover:bg-accent/50 border rounded-xl p-4 transition-all cursor-pointer shadow-sm hover:shadow-md",
                getScoreBg(session.intentScore)
            )}
        >
            <div className="flex justify-between items-start mb-3">
                <div className="flex items-center gap-2">
                    <div className={cn("text-2xl font-bold", getScoreColor(session.intentScore))}>
                        {session.intentScore}
                    </div>
                    <div className="flex flex-col">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Score</span>
                        <div className="flex items-center gap-1 flex-wrap">
                            <div
                                className={cn(
                                    "text-xs font-medium px-1.5 py-0.5 rounded-full w-fit",
                                    session.intentCategory === "Lead"
                                        ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400"
                                        : session.intentCategory === "Researcher"
                                            ? "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400"
                                            : "bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-400"
                                )}
                            >
                                {session.intentCategory}
                            </div>
                            {isBot && (
                                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400">
                                    Bot
                                </span>
                            )}
                            {(session.flags?.isVPN || session.flags?.isProxy) && (
                                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-purple-500/15 text-purple-600 dark:text-purple-400">
                                    VPN
                                </span>
                            )}
                            {session.geo?.source === "gps" && (
                                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-green-500/15 text-green-600 dark:text-green-400">
                                    GPS
                                </span>
                            )}
                        </div>
                    </div>
                </div>
                {isLive && (
                    <div className="flex items-center gap-1.5 text-[10px] font-bold text-emerald-500 uppercase tracking-wider">
                        <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        Live
                    </div>
                )}
            </div>

            <div className="space-y-1.5 text-sm">
                <div className="flex items-center gap-2 text-muted-foreground">
                    <MapPin className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate" title={locationText}>
                        {locationText}
                    </span>
                </div>

                {session.organizationName && (
                    <div className="flex items-center gap-2 text-muted-foreground text-xs">
                        <Building2 className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate" title={session.organizationName}>
                            {session.organizationName}
                        </span>
                    </div>
                )}

                <div className="flex items-center gap-2 text-muted-foreground">
                    <MousePointer2 className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate max-w-[240px]" title={lastPage}>
                        {lastPage}
                    </span>
                </div>

                <div className="flex items-center gap-2 text-muted-foreground text-xs">
                    <Monitor className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                        {session.deviceType || "Unknown"} · {session.browser || "Unknown"} · {session.os || "Unknown"}
                    </span>
                </div>
            </div>

            <div className="mt-4 pt-3 border-t flex flex-col gap-1.5 text-xs text-muted-foreground">
                <span className="font-mono text-[10px] break-all">{session.sessionId}</span>
                <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        {new Date(session.lastActivityAt).toLocaleString([], {
                            month: "short",
                            day: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                        })}
                    </span>
                    <span className="flex items-center gap-1">
                        <Activity className="w-3 h-3" />
                        {session.totalPageViews || 0} Views
                    </span>
                </div>
            </div>
        </motion.div>
    );
}

function SessionDetailPanel({
    session,
    isLive,
    onClose,
}: {
    session: any;
    isLive: boolean;
    onClose: () => void;
}) {
    const getDeviceIcon = (type: string) => {
        switch ((type || "").toLowerCase()) {
            case "mobile":
                return <Smartphone className="w-4 h-4" />;
            case "tablet":
                return <Monitor className="w-4 h-4 rotate-90" />;
            case "bot":
                return <Bot className="w-4 h-4" />;
            case "desktop":
            default:
                return <Monitor className="w-4 h-4" />;
        }
    };

    const pages = session.pagesVisited || [];

    return (
        <div className="h-full flex flex-col bg-background text-foreground">
            {/* Header */}
            <div className="p-6 border-b flex items-start justify-between bg-muted/30">
                <div>
                    <div className="flex items-center gap-2 mb-2">
                        <h2 className="text-2xl font-bold tracking-tight">Session Details</h2>
                        {isLive && (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-500 text-xs font-bold uppercase">
                                Live
                            </span>
                        )}
                    </div>
                    <div className="font-mono text-sm text-muted-foreground bg-muted w-fit px-2 py-1 rounded">
                        ID: {session.sessionId}
                    </div>
                </div>
                <button onClick={onClose} className="p-2 hover:bg-muted rounded-full transition-colors">
                    <X className="w-5 h-5" />
                </button>
            </div>

            {/* Content */}
            <div className="flex-1 overflow-y-auto p-6 space-y-8">
                {/* Score Section */}
                <div className="grid grid-cols-2 gap-4">
                    <div className="p-4 bg-card border rounded-xl text-center shadow-sm">
                        <div className="text-sm text-muted-foreground mb-1 uppercase tracking-wider font-semibold">Intent Score</div>
                        <div className="text-4xl font-bold text-primary">{session.intentScore}</div>
                        <div className="text-xs text-muted-foreground mt-1">Based on signals</div>
                    </div>
                    <div className="p-4 bg-card border rounded-xl text-center shadow-sm">
                        <div className="text-sm text-muted-foreground mb-1 uppercase tracking-wider font-semibold">Classification</div>
                        <div className="text-xl font-bold mt-1">{session.intentCategory}</div>
                    </div>
                </div>

                {/* Identity & Tech */}
                <div className="rounded-xl border bg-card/50 p-4 shadow-sm">
                    <h3 className="text-lg font-semibold flex items-center gap-2 mb-4">
                        <Shield className="w-4 h-4 text-primary" />
                        Identity & Tech
                    </h3>
                    <div className="space-y-3 text-sm">
                        <div className="flex justify-between items-center py-2 border-b border-border/50">
                            <span className="text-muted-foreground flex items-center gap-2">
                                <Globe className="w-4 h-4" /> Location
                            </span>
                            <span className="font-medium text-right">
                                {session.geo?.city
                                    ? `${session.geo.city}, ${session.geo.region ? session.geo.region + ", " : ""}${session.geo.country}`
                                    : session.geo?.country || "Unknown"}
                                {session.geo?.source === "gps" && (
                                    <span
                                        className="ml-2 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-green-100 text-green-800 border border-green-200"
                                        title={`High Accuracy (${session.geo.accuracy}m)`}
                                    >
                                        GPS: ±{Math.round(session.geo.accuracy)}m
                                    </span>
                                )}
                            </span>
                        </div>

                        {session.deviceFingerprint && (
                            <div className="flex flex-col py-3 border-b border-border/50 gap-2">
                                <span className="text-muted-foreground flex items-center gap-2 text-xs font-semibold uppercase tracking-wider">
                                    <Shield className="w-3 h-3" /> Hardware Fingerprint
                                </span>
                                <div className="grid grid-cols-1 gap-2 mt-1">
                                    {session.deviceFingerprint.renderer && (
                                        <div className="bg-muted p-2 rounded-md border border-border/50 text-xs font-mono" title={session.deviceFingerprint.renderer}>
                                            <span className="text-[10px] text-muted-foreground uppercase mb-0.5 block">Graphic Renderer (GPU)</span>
                                            <span className="truncate block">{session.deviceFingerprint.renderer}</span>
                                        </div>
                                    )}
                                    <div className="grid grid-cols-2 gap-2">
                                        {session.deviceFingerprint.hardwareConcurrency && (
                                            <div className="bg-muted p-2 rounded-md border border-border/50 text-xs font-mono">
                                                <span className="text-[10px] text-muted-foreground uppercase mb-0.5 block">CPU Cores</span>
                                                <span className="font-bold">{session.deviceFingerprint.hardwareConcurrency} Logical Cores</span>
                                            </div>
                                        )}
                                        {session.deviceFingerprint.deviceMemory && (
                                            <div className="bg-muted p-2 rounded-md border border-border/50 text-xs font-mono">
                                                <span className="text-[10px] text-muted-foreground uppercase mb-0.5 block">System RAM</span>
                                                <span className="font-bold">~{session.deviceFingerprint.deviceMemory} GB</span>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                        )}

                        <div className="flex justify-between items-center py-2 border-b border-border/50">
                            <span className="text-muted-foreground flex items-center gap-2">
                                {getDeviceIcon(session.deviceType)} Device
                            </span>
                            <span className="font-medium text-right">
                                {session.deviceType || "Unknown"}{" "}
                                <span className="text-muted-foreground">({session.os || "Unknown OS"})</span>
                            </span>
                        </div>
                        <div className="flex justify-between items-center py-2 border-b border-border/50">
                            <span className="text-muted-foreground flex items-center gap-2">
                                <Globe className="w-4 h-4" /> Browser
                            </span>
                            <span className="font-medium text-right">{session.browser || "Unknown"}</span>
                        </div>
                        <div className="flex justify-between items-center py-2 border-b border-border/50">
                            <span className="text-muted-foreground flex items-center gap-2">
                                <Building2 className="w-4 h-4" /> Organization
                            </span>
                            <span className="font-medium text-right">{session.organizationName || "Unknown"}</span>
                        </div>
                        <div className="flex justify-between items-center py-2 border-b border-border/50">
                            <span className="text-muted-foreground flex items-center gap-2">
                                <Shield className="w-4 h-4" /> Network Flags
                            </span>
                            <div className="flex items-center gap-1.5 flex-wrap justify-end">
                                {session.flags?.isVPN && <span className="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-500">VPN</span>}
                                {session.flags?.isProxy && <span className="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-500">Proxy</span>}
                                {session.flags?.isDataCenter && <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-500">Data Center</span>}
                                {session.flags?.isMobile && <span className="text-[10px] px-1.5 py-0.5 rounded bg-green-500/15 text-green-500">Mobile</span>}
                                {!session.flags?.isVPN && !session.flags?.isProxy && !session.flags?.isDataCenter && !session.flags?.isMobile && (
                                    <span className="text-xs text-muted-foreground">Residential / Direct</span>
                                )}
                            </div>
                        </div>
                        <div className="flex justify-between items-center py-2">
                            <span className="text-muted-foreground flex items-center gap-2">
                                <LinkIcon className="w-4 h-4" /> Referrer
                            </span>
                            <span className="font-medium truncate max-w-[200px] text-right" title={session.referrer}>
                                {session.referrer || "Direct / None"}
                            </span>
                        </div>
                    </div>
                </div>

                {/* Activity Stats */}
                <div className="space-y-4">
                    <h3 className="text-lg font-semibold flex items-center gap-2">
                        <Activity className="w-4 h-4 text-primary" />
                        Activity Stats
                    </h3>
                    <div className="grid grid-cols-2 gap-4 text-sm">
                        <div className="flex flex-col p-3 bg-muted/30 rounded-lg border border-border/50">
                            <span className="text-muted-foreground text-xs mb-1">Started At</span>
                            <span className="font-medium">{new Date(session.startedAt).toLocaleString()}</span>
                        </div>
                        <div className="flex flex-col p-3 bg-muted/30 rounded-lg border border-border/50">
                            <span className="text-muted-foreground text-xs mb-1">Duration</span>
                            <span className="font-medium">
                                {Math.floor((session.totalTimeSpent || 0) / 60)}m {Math.floor((session.totalTimeSpent || 0) % 60)}s
                            </span>
                        </div>
                        <div className="flex flex-col p-3 bg-muted/30 rounded-lg border border-border/50">
                            <span className="text-muted-foreground text-xs mb-1">Page Views</span>
                            <span className="font-medium">{session.totalPageViews || 0}</span>
                        </div>
                        <div className="flex flex-col p-3 bg-muted/30 rounded-lg border border-border/50">
                            <span className="text-muted-foreground text-xs mb-1">Last Active</span>
                            <span className="font-medium">{new Date(session.lastActivityAt).toLocaleTimeString()}</span>
                        </div>
                    </div>
                </div>

                {/* Journey Timeline */}
                <div className="space-y-4">
                    <h3 className="text-lg font-semibold flex items-center gap-2">
                        <MousePointer2 className="w-4 h-4 text-primary" />
                        Page Journey
                    </h3>
                    <div className="relative border-l-2 border-muted ml-3 pl-8 pb-4 space-y-8">
                        {pages.map((page: string, i: number) => (
                            <div key={i} className="relative group">
                                <span
                                    className={cn(
                                        "absolute -left-[41px] top-0 flex h-6 w-6 items-center justify-center rounded-full border bg-background text-[10px] font-medium transition-colors",
                                        i === 0 ? "border-primary text-primary" : "text-muted-foreground"
                                    )}
                                >
                                    {i + 1}
                                </span>
                                <div className="flex flex-col gap-1">
                                    <div className="text-sm font-medium break-all text-foreground hover:text-primary transition-colors">
                                        <a href={page} target="_blank" rel="noreferrer" className="flex items-center gap-1 hover:underline">
                                            {page.replace(/^https?:\/\/[^/]+/, "") || "/"}
                                            <ExternalLink className="w-3 h-3 opacity-50" />
                                        </a>
                                    </div>
                                    <div className="text-xs text-muted-foreground font-mono truncate" title={page}>
                                        {page}
                                    </div>
                                </div>
                            </div>
                        ))}
                        {pages.length === 0 && (
                            <div className="text-sm text-muted-foreground italic">No pages recorded yet.</div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
