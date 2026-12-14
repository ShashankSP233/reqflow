import { useState, useEffect, useMemo } from "react";
import { Link } from "wouter";
import { useListRequisitions, getListRequisitionsQueryKey } from "@workspace/api-client-react";
import { formatINR, formatDate } from "@/lib/format";
import { StatusBadge } from "@/components/requisition/StatusBadge";
import { PriorityBadge } from "@/components/requisition/PriorityBadge";
import { Input } from "@/components/ui/input";
import { Search, PlusCircle, FilterX, MapPin, Calendar } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useRole } from "@/context/RoleContext";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

const STATUS_OPTIONS = [
  { value: "draft", label: "Draft" },
  { value: "pending_checkers", label: "Pending Checkers" },
  { value: "pending_approver", label: "Pending Approval" },
  { value: "on_hold", label: "On Hold" },
  { value: "approved", label: "Approved" },
  { value: "rejected", label: "Rejected" },
  { value: "in_progress", label: "In Progress" },
  { value: "completed", label: "Completed" },
];

const PRIORITY_OPTIONS = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "urgent", label: "Urgent" },
];

const SORT_OPTIONS = [
  { value: "date_desc", label: "Date: Newest first" },
  { value: "date_asc", label: "Date: Oldest first" },
  { value: "priority_desc", label: "Priority: Urgent first" },
  { value: "priority_asc", label: "Priority: Low first" },
  { value: "value_desc", label: "Value: High to low" },
  { value: "value_asc", label: "Value: Low to high" },
] as const;

type SortOption = (typeof SORT_OPTIONS)[number]["value"];

const PRIORITY_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, urgent: 3 };

type RequisitionRow = {
  id: number;
  requisition_date?: string | null;
  created_at?: string | null;
  priority?: string | null;
  total_expected_cost?: number | string | null;
};

function dateKey(req: RequisitionRow) {
  const time = Date.parse(req.requisition_date ?? req.created_at ?? "");
  return Number.isNaN(time) ? 0 : time;
}

function sortRequisitions<T extends RequisitionRow>(rows: T[], sort: SortOption): T[] {
  // Newest-first is the tie-breaker for every sort so equal values stay in a stable, sensible order.
  const byDateDesc = (a: T, b: T) => dateKey(b) - dateKey(a) || b.id - a.id;
  const compare: Record<SortOption, (a: T, b: T) => number> = {
    date_desc: byDateDesc,
    date_asc: (a, b) => dateKey(a) - dateKey(b) || a.id - b.id,
    priority_desc: (a, b) => (PRIORITY_RANK[b.priority ?? ""] ?? -1) - (PRIORITY_RANK[a.priority ?? ""] ?? -1) || byDateDesc(a, b),
    priority_asc: (a, b) => (PRIORITY_RANK[a.priority ?? ""] ?? 99) - (PRIORITY_RANK[b.priority ?? ""] ?? 99) || byDateDesc(a, b),
    value_desc: (a, b) => Number(b.total_expected_cost ?? 0) - Number(a.total_expected_cost ?? 0) || byDateDesc(a, b),
    value_asc: (a, b) => Number(a.total_expected_cost ?? 0) - Number(b.total_expected_cost ?? 0) || byDateDesc(a, b),
  };
  return [...rows].sort(compare[sort]);
}

const DRAFT_KEY = "reqflow:create-requisition-draft";
const LIST_PREFERENCES_KEY = "reqflow:requisitions-list";

function readListPreferences(userId: number) {
  try {
    const saved = sessionStorage.getItem(`${LIST_PREFERENCES_KEY}:${userId}`);
    if (saved) return JSON.parse(saved) as { searchInput?: string; statusFilter?: string; priorityFilter?: string; hasQueriesFilter?: string; tab?: string; sort?: string };
  } catch {
    // Ignore unavailable or invalid session storage and use the defaults.
  }
  return {};
}

export default function RequisitionsList() {
  const { user } = useRole();
  const { toast } = useToast();
  const savedPreferences = readListPreferences(user.id);
  const urlParams = new URLSearchParams(window.location.search);
  const hasQueriesFromUrl = urlParams.get("has_queries") === "true";
  const updatesDueFromUrl = urlParams.get("updates_due_today") === "true";
  const clearDraft = () => {
  localStorage.removeItem(DRAFT_KEY);
    toast({
      title: "Draft cleared",
      description: "The saved requisition draft has been removed.",
    });
  };
  const [searchInput, setSearchInput] = useState(updatesDueFromUrl ? "" : savedPreferences.searchInput ?? "");
  const [search, setSearch] = useState(updatesDueFromUrl ? "" : savedPreferences.searchInput ?? "");
  const [statusFilter, setStatusFilter] = useState(updatesDueFromUrl ? "updates_due_today" : hasQueriesFromUrl || savedPreferences.hasQueriesFilter === "yes" ? "has_queries" : savedPreferences.statusFilter ?? "open");
  const [priorityFilter, setPriorityFilter] = useState(updatesDueFromUrl ? "all" : savedPreferences.priorityFilter ?? "all");
  const [tab, setTab] = useState(updatesDueFromUrl ? "all" : savedPreferences.tab === "action" ? "action" : "all");
  const [sort, setSort] = useState<SortOption>(
    SORT_OPTIONS.some(o => o.value === savedPreferences.sort) ? (savedPreferences.sort as SortOption) : "date_desc",
  );

  useEffect(() => {
    try {
      sessionStorage.setItem(`${LIST_PREFERENCES_KEY}:${user.id}`, JSON.stringify({ searchInput, statusFilter, priorityFilter, tab, sort }));
    } catch {
      // Filtering continues to work when storage is unavailable.
    }
  }, [user.id, searchInput, statusFilter, priorityFilter, tab, sort]);

  // Debounce: wait for a short pause in typing before actually searching,
  // rather than firing a request on every keystroke.
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const params: Record<string, string | number | boolean | undefined> = {};
  if (statusFilter === "has_queries") params.has_queries = true;
  else if (statusFilter === "updates_due_today") params.updates_due_today = true;
  else if (statusFilter !== "all") params.status = statusFilter;
  if (priorityFilter !== "all") params.priority = priorityFilter;
  if (user.role === "site_user") params.raised_by_id = user.id;
  // if (user.role === "purchase_member") params.assigned_to_id = user.id;
  if (user.role === "checker") params.checker_id = user.id;
  if (search) params.search = search;
  if (tab === "action") params.needs_action = true;

  const { data: rawRequisitions, isLoading } = useListRequisitions(params as Parameters<typeof useListRequisitions>[0]);
  const requisitions = useMemo(
    () => (rawRequisitions ? sortRequisitions(rawRequisitions as (typeof rawRequisitions[number] & RequisitionRow)[], sort) : rawRequisitions),
    [rawRequisitions, sort],
  );

  const hasFilters = statusFilter !== "open" || priorityFilter !== "all" || !!search || tab === "action";

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-5">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Requisitions</h1>
          <p className="text-muted-foreground text-sm mt-0.5">All purchase requests across sites</p>
        </div>
        {user.role === "site_user" && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={clearDraft}
              data-testid="button-clear-draft"
            >
              Clear Draft
            </Button>

            <Link
              href="/requisitions/new"
              className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground shadow hover:bg-primary/90 transition-colors"
              data-testid="button-create-req"
            >
              <PlusCircle className="w-4 h-4" />
              New Requisition
            </Link>
          </div>
        )}
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label="Requisition views">
          <TabsTrigger value="all">All Requisitions</TabsTrigger>
          <TabsTrigger value="action">Needs My Action</TabsTrigger>
        </TabsList>
      </Tabs>

      <div className="flex flex-col sm:flex-row gap-3 items-center">
        <div className="relative flex-1 w-full">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Search requisitions, items, or any workflow member..." className="pl-9 w-full" value={searchInput} onChange={(e) => setSearchInput(e.target.value)} data-testid="input-search" />
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-full sm:w-[180px]" data-testid="select-status">
            <SelectValue placeholder="Status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="open">Open (Active)</SelectItem>
            <SelectItem value="all">All Statuses</SelectItem>
            {user.role === "purchase_member" && <SelectItem value="updates_due_today">Needs Update Today</SelectItem>}
            <SelectItem value="not_completed">Not Completed</SelectItem>
            <SelectItem value="has_queries">Has Open Queries</SelectItem>
            {STATUS_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={priorityFilter} onValueChange={setPriorityFilter}>
          <SelectTrigger className="w-full sm:w-[140px]" data-testid="select-priority">
            <SelectValue placeholder="Priority" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Priorities</SelectItem>
            {PRIORITY_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={(v) => setSort(v as SortOption)}>
          <SelectTrigger className="w-full sm:w-[190px]" data-testid="select-sort">
            <SelectValue placeholder="Sort by" />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
          </SelectContent>
        </Select>
        {hasFilters && (
          <button onClick={() => { setStatusFilter("open"); setPriorityFilter("all"); setSearchInput(""); setSearch(""); }} className="p-2 text-muted-foreground hover:text-foreground" title="Clear" data-testid="button-clear-filters">
            <FilterX className="w-4 h-4" />
          </button>
        )}
      </div>

      <div className="rounded-lg border bg-card overflow-hidden shadow-sm">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/40">
              <TableHead>Ref No.</TableHead>
              <TableHead>Purpose / Requester</TableHead>
              <TableHead>Site</TableHead>
              <TableHead>Priority</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Est. Value (₹)</TableHead>
              <TableHead className="text-right">Date</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 5 }).map((_, i) => (
                <TableRow key={i}>
                  {Array.from({ length: 7 }).map((_, j) => <TableCell key={j}><Skeleton className="h-4 w-full" /></TableCell>)}
                </TableRow>
              ))
            ) : !requisitions?.length ? (
              <TableRow>
                <TableCell colSpan={7} className="h-32 text-center text-muted-foreground text-sm">
                  {hasFilters ? "No requisitions match your filters." : "No requisitions yet."}
                </TableCell>
              </TableRow>
            ) : (
              requisitions.map((req) => (
                <TableRow key={req.id} className="cursor-pointer hover:bg-muted/40 group" data-testid={`row-req-${req.id}`}>
                  <TableCell>
                    <Link href={`/requisitions/${req.id}`} className="block">
                      <span className="font-mono text-sm font-semibold text-primary group-hover:underline">{req.ref_number}</span>
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Link href={`/requisitions/${req.id}`} className="block">
                      <p className="font-medium text-sm truncate max-w-[200px]">{req.purpose ?? "—"}</p>
                      <p className="text-xs text-muted-foreground">{req.raised_by_name}</p>
                    </Link>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    <span className="flex items-center gap-1"><MapPin className="w-3 h-3" />{req.site_name ?? "—"}</span>
                  </TableCell>
                  <TableCell><PriorityBadge priority={req.priority} /></TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-1">
                      <StatusBadge status={req.status} />
                      {(req.open_query_count ?? 0) > 0 && (
                        <Link href={`/requisitions/${req.id}`} className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700 hover:bg-red-100" data-testid={`badge-open-queries-${req.id}`}>
                          {req.open_query_count} open quer{req.open_query_count === 1 ? "y" : "ies"}
                        </Link>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-right font-medium text-sm">{formatINR(req.total_expected_cost)}</TableCell>
                  <TableCell className="text-right text-muted-foreground text-xs">
                    <span className="flex items-center justify-end gap-1"><Calendar className="w-3 h-3" />{formatDate(req.requisition_date)}</span>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {requisitions && <p className="text-xs text-muted-foreground text-right">{requisitions.length} requisition{requisitions.length !== 1 ? "s" : ""} shown</p>}
    </div>
  );
}
