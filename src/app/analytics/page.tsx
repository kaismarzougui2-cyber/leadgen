import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import AnalyticsClient from "@/components/AnalyticsClient";
import type { SupabaseClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

export const metadata = { title: "Analytics – LeadVibe" };

const STATUSES = [
  "À appeler", "A répondu", "N'a pas répondu", "Réfléchit",
  "À rappeler", "Intéressé", "Pas intéressé", "Client signé", "Ne pas rappeler",
] as const;

// Les stats sont lues dans le fuseau de l'utilisateur, pas en UTC :
// sinon un appel passé à 00h30 à Paris est compté la veille.
const TZ = "Europe/Paris";
const PARIS_HOUR = new Intl.DateTimeFormat("fr-FR", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" });
const PARIS_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

const hourOf = (iso: string) => Number(PARIS_HOUR.format(new Date(iso)));
const dayOf = (d: Date | string) => PARIS_DAY.format(typeof d === "string" ? new Date(d) : d);

/** Lundi de la semaine d'une date, au format YYYY-MM-DD. */
function weekStartOf(iso: string): string {
  const day = dayOf(iso);
  const d = new Date(`${day}T00:00:00Z`);
  const dow = d.getUTCDay(); // 0 = dimanche
  d.setUTCDate(d.getUTCDate() - (dow === 0 ? 6 : dow - 1));
  return d.toISOString().slice(0, 10);
}

/** Compte exact côté base, sans transférer les lignes. */
async function countRows(
  supabase: SupabaseClient,
  table: string,
  userId: string,
  refine?: (q: ReturnType<ReturnType<SupabaseClient["from"]>["select"]>) => unknown
): Promise<number> {
  let query = supabase.from(table).select("*", { count: "exact", head: true }).eq("user_id", userId);
  if (refine) query = refine(query) as typeof query;
  const { count, error } = await query;
  if (error) {
    console.error(`[analytics] count ${table}:`, error.message);
    return 0;
  }
  return count ?? 0;
}

/**
 * Lit toutes les lignes par pages de 1 000.
 * Indispensable : l'API Supabase plafonne chaque réponse (max_rows), donc un
 * simple .range(0, 9999) renvoyait un sous-ensemble arbitraire des lignes et
 * les statistiques récentes disparaissaient dès que la table dépassait ce seuil.
 */
async function fetchAll<T>(
  supabase: SupabaseClient,
  table: string,
  columns: string,
  userId: string,
  orderColumn: string,
  since?: string
): Promise<T[]> {
  const PAGE = 1000;
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = supabase
      .from(table)
      .select(columns)
      .eq("user_id", userId)
      .order(orderColumn, { ascending: false })
      .range(from, from + PAGE - 1);
    if (since) query = query.gte(orderColumn, since);

    const { data, error } = await query;
    if (error) {
      console.error(`[analytics] ${table}:`, error.message);
      break;
    }
    if (!data || data.length === 0) break;
    rows.push(...(data as T[]));
    if (data.length < PAGE) break;
  }
  return rows;
}

export default async function AnalyticsPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/");

  const uid = user.id;
  const now = new Date();

  const iso = (daysAgo: number) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - daysAgo);
    return d.toISOString();
  };
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

  // ── KPI : comptés en base, donc exacts quel que soit le volume ────────────
  const [
    totalProspects,
    interestedCount,
    signedCount,
    callbackCount,
    searchesThisMonth,
    statusEntries,
    recentProspects,
    recentCalls,
    recentSearches,
    { data: sub },
  ] = await Promise.all([
    countRows(supabase, "prospects", uid),
    countRows(supabase, "prospects", uid, (q) => q.in("status", ["Intéressé", "Client signé"])),
    countRows(supabase, "prospects", uid, (q) => q.eq("status", "Client signé")),
    countRows(supabase, "prospects", uid, (q) => q.not("callback_at", "is", null)),
    countRows(supabase, "searches", uid, (q) => q.gte("created_at", monthStart)),
    Promise.all(
      STATUSES.map(async (s) => [s, await countRows(supabase, "prospects", uid, (q) => q.eq("status", s))] as const)
    ),
    fetchAll<{ created_at: string }>(supabase, "prospects", "created_at", uid, "created_at", iso(56)),
    fetchAll<{ called_at: string }>(supabase, "call_logs", "called_at", uid, "called_at", iso(90)),
    fetchAll<{ query_job: string | null }>(supabase, "searches", "query_job, created_at", uid, "created_at", iso(90)),
    supabase
      .from("subscriptions")
      .select("plan, searches_used, searches_limit, extra_credits")
      .eq("user_id", uid)
      .maybeSingle(),
  ]);

  const conversionRate = totalProspects > 0 ? Math.round((interestedCount / totalProspects) * 100) : 0;

  const statusCounts: Record<string, number> = {};
  for (const [status, count] of statusEntries) {
    if (count > 0) statusCounts[status] = count;
  }

  // ── Prospects ajoutés par semaine (8 dernières semaines) ──────────────────
  const weeks: Record<string, number> = {};
  for (const p of recentProspects) {
    const wk = weekStartOf(p.created_at);
    weeks[wk] = (weeks[wk] ?? 0) + 1;
  }
  const weeklyTrend = Object.entries(weeks)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, count]) => ({ week: week.slice(5), count }));

  // ── Heatmap : heure des appels (90 derniers jours, heure de Paris) ────────
  const hourCounts = Array.from({ length: 24 }, (_, h) => ({ hour: h, calls: 0 }));
  for (const log of recentCalls) {
    const h = hourOf(log.called_at);
    if (h >= 0 && h <= 23) hourCounts[h].calls += 1;
  }

  // ── Appels des 7 derniers jours (jours calendaires de Paris) ──────────────
  const last7Keys = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - (6 - i));
    return dayOf(d);
  });
  const callsPerDay: Record<string, number> = {};
  for (const log of recentCalls) {
    const key = dayOf(log.called_at);
    callsPerDay[key] = (callsPerDay[key] ?? 0) + 1;
  }
  const callsLast7Days = last7Keys.map((key) => ({ day: key.slice(5), calls: callsPerDay[key] ?? 0 }));

  // ── Top métiers prospectés ────────────────────────────────────────────────
  const jobCounts: Record<string, number> = {};
  for (const s of recentSearches) {
    if (s.query_job) jobCounts[s.query_job] = (jobCounts[s.query_job] ?? 0) + 1;
  }
  const topJobs = Object.entries(jobCounts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5)
    .map(([job, count]) => ({ job, count }));

  return (
    <AnalyticsClient
      totalProspects={totalProspects}
      interestedCount={interestedCount}
      signedCount={signedCount}
      callbackCount={callbackCount}
      conversionRate={conversionRate}
      searchesThisMonth={searchesThisMonth}
      statusCounts={statusCounts}
      weeklyTrend={weeklyTrend}
      hourCounts={hourCounts}
      topJobs={topJobs}
      callsLast7Days={callsLast7Days}
      plan={sub?.plan ?? "free"}
      searchesUsed={sub?.searches_used ?? 0}
      searchesLimit={(sub?.searches_limit ?? 5) + (sub?.extra_credits ?? 0)}
      userEmail={user.email ?? ""}
    />
  );
}
